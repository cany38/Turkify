use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;
use tokio::sync::watch;

use crate::transfer_align::{align_track_ids, write_shared_settings};
use crate::transfer_files::{copy_one, heal_covers, reachable, sweep_partials};
use crate::transfer_merge::{merge_library, pending_tracks, source_library_ids};
use crate::transfer_peer::{remote_library, remote_settings, remote_tracks};
use crate::transfer_state::TransferState;

pub fn start_transfer(
    state: &Arc<TransferState>,
    id: String,
    device_url: String,
    token: Option<String>,
    musics: PathBuf,
) {
    if state
        .jobs
        .lock()
        .unwrap()
        .get(&id)
        .is_some_and(|job| job.state == "cancelled")
    {
        return;
    }
    let (abort, cancel) = watch::channel(false);
    state.aborts.lock().unwrap().insert(id.clone(), abort);
    let state = state.clone();
    tauri::async_runtime::spawn(async move {
        run_transfer(state, id, device_url, token, musics, cancel).await;
    });
}

async fn run_transfer(
    state: Arc<TransferState>,
    id: String,
    device_url: String,
    token: Option<String>,
    musics: PathBuf,
    cancel: watch::Receiver<bool>,
) {
    let result = async {
        let remote = remote_tracks(&state, &device_url, token.as_deref(), cancel.clone()).await?;
        sweep_partials(&musics);
        let local = std::fs::read_dir(&musics)
            .ok()
            .into_iter()
            .flat_map(|entries| entries.filter_map(Result::ok))
            .filter(|entry| entry.file_type().map(|kind| kind.is_file()).unwrap_or(false))
            .map(|entry| entry.file_name().to_string_lossy().to_lowercase())
            .collect::<HashSet<_>>();
        let local_external = crate::track_meta::read_track_meta(&musics)
            .values()
            .filter_map(|entry| entry.get("externalId").and_then(Value::as_str).map(str::to_string))
            .collect::<HashSet<_>>();
        let pending = pending_tracks(&remote, &local, &local_external);
        update(&state, &id, |job| {
            job.total = pending.len() as u64;
            job.skipped = remote.len().saturating_sub(pending.len()) as u64;
        });
        let mut consecutive = 0;
        let mut source_gone = false;
        for track in pending {
            if *cancel.borrow() {
                update(&state, &id, |job| job.state = "cancelled".into());
                break;
            }
            update(&state, &id, |job| job.current_file = Some(track.title.clone().unwrap_or_else(|| track.file_name.clone())));
            match copy_one(&state, &device_url, token.as_deref(), &track, &musics, cancel.clone()).await {
                Ok(()) => {
                    update(&state, &id, |job| job.copied += 1);
                    consecutive = 0;
                }
                Err(error) => {
                    if *cancel.borrow() {
                        update(&state, &id, |job| job.state = "cancelled".into());
                        break;
                    }
                    consecutive += 1;
                    update(&state, &id, |job| {
                        job.failed += 1;
                        job.last_error = Some(error);
                    });
                    if !reachable(&state, &device_url, cancel.clone()).await {
                        if *cancel.borrow() {
                            update(&state, &id, |job| job.state = "cancelled".into());
                        } else {
                            update(&state, &id, |job| {
                                job.state = "error".into();
                                job.error = Some(format!("Cihaz baglantisi koptu. {} parca alindi, aktarim durduruldu.", job.copied));
                            });
                        }
                        source_gone = true;
                        break;
                    }
                    if consecutive >= 5 {
                        update(&state, &id, |job| {
                            job.state = "error".into();
                            job.error = Some(format!("Ust uste {consecutive} parca alinamadi (son hata: {}). {} parca alindi, aktarim durduruldu.", job.last_error.clone().unwrap_or_default(), job.copied));
                        });
                        break;
                    }
                }
            }
        }
        if state.jobs.lock().unwrap().get(&id).is_some_and(|job| job.state == "running") {
            heal_covers(&state, &device_url, token.as_deref(), &remote, &musics, cancel.clone()).await;
        }
        let should_sync = state.jobs.lock().unwrap().get(&id).is_some_and(|job| job.state == "running" || (job.state == "error" && !source_gone));
        if should_sync {
            pull_bookkeeping(&state, &id, &device_url, token.as_deref(), &remote, &musics, cancel.clone()).await;
        }
        if state.jobs.lock().unwrap().get(&id).is_some_and(|job| job.state == "running") {
            update(&state, &id, |job| job.state = if *cancel.borrow() { "cancelled".into() } else { "done".into() });
        }
        Ok::<(), String>(())
    }.await;
    if let Err(error) = result {
        update(&state, &id, |job| {
            job.state = if *cancel.borrow() {
                "cancelled".into()
            } else {
                "error".into()
            };
            job.error = Some(error);
        });
    }
    update(&state, &id, |job| {
        job.current_file = None;
        job.finished_at = Some(crate::remote_error::now_ms());
    });
    state.aborts.lock().unwrap().remove(&id);
    state.sweep();
}

fn update(
    state: &Arc<TransferState>,
    id: &str,
    action: impl FnOnce(&mut crate::transfer_state::TransferJob),
) {
    if let Some(job) = state.jobs.lock().unwrap().get_mut(id) {
        action(job);
    }
}

async fn pull_bookkeeping(
    state: &Arc<TransferState>,
    id: &str,
    device_url: &str,
    token: Option<&str>,
    remote: &[crate::transfer_peer::RemoteTrack],
    musics: &PathBuf,
    cancel: watch::Receiver<bool>,
) {
    let mapping = align_track_ids(remote, musics);
    match remote_library(state, device_url, token, cancel.clone()).await {
        Ok(remote_state) if !remote_state.is_null() => {
            let local = crate::library_write::read_library_for_transfer(musics);
            let merged =
                merge_library(&local, &remote_state, &mapping, &source_library_ids(remote));
            match crate::library_write::write_library_for_transfer(musics, &merged) {
                Ok(_) => update(state, id, |job| job.library_merged = Some(true)),
                Err(error) => {
                    update(state, id, |job| {
                        job.sync_error = Some(format!(
                            "Listeler birlestirilemedi ({error}). Sarkilar duruyor."
                        ));
                    });
                }
            }
        }
        Ok(_) => update(state, id, |job| {
            job.sync_error = Some("Cihaz liste vermedi. Sarkilar duruyor.".into())
        }),
        Err(error) => {
            update(state, id, |job| {
                job.sync_error = Some(format!(
                    "Listeler birlestirilemedi ({error}). Sarkilar duruyor."
                ));
            });
        }
    }
    match remote_settings(state, device_url, token, cancel).await {
        Ok(bundle) if !bundle.is_null() => {
            let bundle = match bundle.as_object() {
                Some(record) => {
                    let mut record = record.clone();
                    record.remove("spotify");
                    Value::Object(record)
                }
                None => bundle,
            };
            if write_shared_settings(&bundle, musics) {
                update(state, id, |job| job.settings_state = Some("pulled".into()));
            } else {
                update(state, id, |job| {
                    job.settings_state = Some("error".into());
                    job.settings_error = Some("Ayarlar alinamadi (write failed).".into());
                });
            }
        }
        Ok(_) => update(state, id, |job| {
            job.settings_state = Some("not_staged".into())
        }),
        Err(error) => update(state, id, |job| {
            job.settings_state = Some("error".into());
            job.settings_error = Some(format!("Ayarlar alinamadi ({error})."));
        }),
    }
}
