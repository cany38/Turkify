use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use http_body_util::BodyExt;
use hyper::{Request, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::AppHandle;
use tokio::sync::watch;

use crate::download_api::{error, host_only_rejection, response, DownloadShared};
use crate::download_support::{
    download_tracked_audio, embed_cover_in_m4a, inspect_audio_file, remove_dir_with_retry,
    YOUTUBE_RATE_LIMITED,
};
use crate::media::{is_meta_entry, ResponseBody};
use crate::playback_api::{matches_audio_format, parse_audio_format, AudioFormat};
use crate::remote_error::now_ms;
use crate::track_meta::{read_track_meta, read_track_meta_raw, write_track_meta};

const JOB_FILE: &str = ".turkify-codec-migration.json";
const MIN_BYTES: u64 = 1024;
const MAX_BYTES: u64 = 80 * 1024 * 1024;

fn safe_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_alphanumeric())
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn safe_file_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 255
        && value != "."
        && value != ".."
        && !value.contains('/')
        && !value.contains('\\')
        && !value.contains(':')
        && !value.chars().any(char::is_control)
        && Path::new(value).file_name().and_then(|name| name.to_str()) == Some(value)
}

fn safe_musics_child(musics: &Path, name: &str) -> Option<PathBuf> {
    if !safe_file_name(name) {
        return None;
    }
    let path = musics.join(name);
    path.starts_with(musics).then_some(path)
}

fn staging_dir(musics: &Path, job_id: &str, library_id: Option<&str>) -> Result<PathBuf, String> {
    if !safe_component(job_id) || library_id.is_some_and(|id| !safe_component(id)) {
        return Err("invalid".into());
    }
    let root = musics.join(".turkify-codec-staging");
    let path = match library_id {
        Some(id) => root.join(job_id).join(id),
        None => root.join(job_id),
    };
    if !path.starts_with(&root) {
        return Err("invalid".into());
    }
    Ok(path)
}

fn valid_replacement_path(musics: &Path, file_name: &str) -> Option<PathBuf> {
    let path = safe_musics_child(musics, file_name)?;
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.file_type().is_file() || !(MIN_BYTES..=MAX_BYTES).contains(&metadata.len()) {
        return None;
    }
    let root = fs::canonicalize(musics).ok()?;
    let replacement = fs::canonicalize(&path).ok()?;
    replacement.starts_with(&root).then_some(path)
}

async fn replacement_is_valid(
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    musics: &Path,
    file_name: &str,
    format: AudioFormat,
) -> bool {
    let Some(path) = valid_replacement_path(musics, file_name) else {
        return false;
    };
    inspect_audio_file(app, &shared.coordinator, &path, None)
        .await
        .map(|info| matches_audio_format(format, &info.codec, &info.ext))
        .unwrap_or(false)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Track {
    library_id: String,
    title: String,
    origin: String,
    external_id: String,
    old_file_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    replacement_file_name: Option<String>,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<Value>,
}

#[derive(Clone, Debug)]
struct Job {
    id: String,
    format: AudioFormat,
    state: String,
    created_at: u64,
    updated_at: u64,
    manual_count: u64,
    tracks: Vec<Track>,
    current_title: Option<String>,
}

fn terminal(track: &Track) -> bool {
    matches!(track.state.as_str(), "completed" | "skipped" | "failed")
}

fn failures(job: &Job) -> Vec<Value> {
    job.tracks
        .iter()
        .filter_map(|track| track.error.clone())
        .collect()
}

fn progress_value(job: &Job) -> Value {
    let completed = job.tracks.iter().filter(|track| terminal(track)).count();
    let succeeded = job
        .tracks
        .iter()
        .filter(|track| track.state == "completed")
        .count();
    let skipped = job
        .tracks
        .iter()
        .filter(|track| track.state == "skipped")
        .count();
    let failures = failures(job);
    let mut value = Map::new();
    value.insert("version".into(), json!(1));
    value.insert("id".into(), json!(job.id));
    value.insert("format".into(), json!(job.format.as_str()));
    value.insert("state".into(), json!(job.state));
    value.insert("createdAt".into(), json!(job.created_at));
    value.insert("updatedAt".into(), json!(job.updated_at));
    value.insert("manualCount".into(), json!(job.manual_count));
    value.insert("tracks".into(), json!(job.tracks));
    value.insert("total".into(), json!(job.tracks.len()));
    value.insert("completed".into(), json!(completed));
    value.insert("succeeded".into(), json!(succeeded));
    value.insert("skipped".into(), json!(skipped));
    value.insert("failed".into(), json!(failures.len()));
    value.insert(
        "percent".into(),
        json!(if job.tracks.is_empty() {
            100
        } else {
            completed * 100 / job.tracks.len()
        }),
    );
    if let Some(title) = &job.current_title {
        value.insert("currentTitle".into(), json!(title));
    }
    value.insert("failures".into(), Value::Array(failures));
    Value::Object(value)
}

fn public_status(job: Option<&Job>) -> Value {
    let Some(job) = job else { return Value::Null };
    let full = progress_value(job);
    let object = full.as_object().unwrap();
    let mut value = Map::new();
    for key in [
        "id",
        "format",
        "state",
        "total",
        "completed",
        "succeeded",
        "skipped",
        "failed",
        "percent",
        "currentTitle",
        "manualCount",
        "failures",
    ] {
        if let Some(item) = object.get(key) {
            value.insert(key.into(), item.clone());
        }
    }
    Value::Object(value)
}

fn save(musics: &Path, job: &mut Job) -> Result<Value, String> {
    job.updated_at = now_ms();
    let normalized = progress_value(job);
    fs::create_dir_all(musics).map_err(|_| "invalid".to_string())?;
    let target = musics.join(JOB_FILE);
    let temporary = musics.join(format!(
        "{JOB_FILE}.tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let result = fs::write(&temporary, serde_json::to_vec(&normalized).unwrap())
        .and_then(|_| fs::rename(&temporary, &target));
    let _ = fs::remove_file(&temporary);
    result.map_err(|_| "invalid".to_string())?;
    Ok(normalized)
}

fn get_status(musics: &Path) -> Result<Option<Job>, String> {
    let text = match fs::read_to_string(musics.join(JOB_FILE)) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("invalid".into()),
    };
    let value: Value = serde_json::from_str(&text).map_err(|_| "invalid".to_string())?;
    let object = value.as_object().ok_or("invalid")?;
    if object.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("invalid".into());
    }
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| safe_component(id))
        .ok_or("invalid")?
        .to_string();
    let format = parse_audio_format(
        object
            .get("format")
            .and_then(Value::as_str)
            .map(str::to_string),
    )
    .map_err(|_| "invalid")?;
    let state = object
        .get("state")
        .and_then(Value::as_str)
        .filter(|state| matches!(*state, "running" | "completed"))
        .ok_or("invalid")?
        .to_string();
    let tracks = object
        .get("tracks")
        .and_then(Value::as_array)
        .ok_or("invalid")?;
    let tracks = tracks
        .iter()
        .map(|value| {
            let track: Track =
                serde_json::from_value(value.clone()).map_err(|_| "invalid".to_string())?;
            if !safe_file_name(&track.old_file_name)
                || !safe_component(&track.library_id)
                || !matches!(
                    track.state.as_str(),
                    "pending"
                        | "downloading"
                        | "replacement_ready"
                        | "metadata_committed"
                        | "completed"
                        | "skipped"
                        | "failed"
                )
                || !matches!(track.origin.as_str(), "spotify" | "youtube")
            {
                return Err("invalid".to_string());
            }
            if track
                .replacement_file_name
                .as_ref()
                .is_some_and(|name| !safe_file_name(name))
            {
                return Err("invalid".to_string());
            }
            Ok(track)
        })
        .collect::<Result<Vec<_>, String>>()?;
    let created_at = object.get("createdAt").and_then(Value::as_u64).unwrap_or(0);
    let updated_at = object
        .get("updatedAt")
        .and_then(Value::as_u64)
        .unwrap_or(created_at);
    let manual_count = object
        .get("manualCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let current_title = object
        .get("currentTitle")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(Some(Job {
        id,
        format,
        state,
        created_at,
        updated_at,
        manual_count,
        tracks,
        current_title,
    }))
}

pub(crate) fn ensure_library_ids(musics: &Path) -> Map<String, Value> {
    let _guard = crate::file_lock::acquire_file_lock(
        &musics.join(".turkify-meta.json"),
        crate::file_lock::LockOwner::Rust,
        Duration::from_secs(10),
    );
    let Some(mut record) = read_track_meta_raw(musics) else {
        return Map::new();
    };
    let mut changed = false;
    for value in record.values_mut() {
        if !is_meta_entry(value)
            || value.get("libraryId").is_some()
            || value.get("origin").is_none()
            || value.get("externalId").is_none()
        {
            continue;
        }
        value
            .as_object_mut()
            .unwrap()
            .insert("libraryId".into(), json!(uuid::Uuid::new_v4().to_string()));
        changed = true;
    }
    if changed {
        let _ = write_track_meta(musics, &record);
    }
    read_track_meta(musics)
}

fn safe_failure(track: &Track, code: &str) -> Value {
    let message = match code {
        "download_failed" => "Kaynak indirilemedi.",
        "invalid_replacement" => "İndirilen yeni dosya doğrulanamadı.",
        "metadata_failed" => "Şarkı bilgileri güvenli biçimde güncellenemedi.",
        _ => "Eski dosya güvenli biçimde kaldırılamadı.",
    };
    json!({"libraryId":track.library_id,"title":track.title,"code":code,"message":message})
}

fn fail_track(musics: &Path, job: &mut Job, index: usize, code: &str) -> Result<(), String> {
    job.tracks[index].state = "failed".into();
    job.tracks[index].error = Some(safe_failure(&job.tracks[index], code));
    job.current_title = None;
    save(musics, job).map(|_| ())
}

async fn finish_metadata_committed(
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    musics: &Path,
    job: &mut Job,
    index: usize,
) -> Result<(), String> {
    let Some(replacement) = job.tracks[index].replacement_file_name.clone() else {
        return fail_track(musics, job, index, "metadata_failed");
    };
    if !safe_file_name(&replacement) || replacement == job.tracks[index].old_file_name {
        return fail_track(musics, job, index, "invalid_replacement");
    }
    let valid = read_track_meta_raw(musics)
        .and_then(|record| record.get(&replacement).cloned())
        .filter(|entry| is_meta_entry(entry))
        .and_then(|entry| {
            entry
                .get("libraryId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        == Some(job.tracks[index].library_id.clone());
    if !valid {
        return fail_track(musics, job, index, "metadata_failed");
    }
    if !replacement_is_valid(app, shared, musics, &replacement, job.format).await {
        return fail_track(musics, job, index, "invalid_replacement");
    }
    let Some(old_path) = safe_musics_child(musics, &job.tracks[index].old_file_name) else {
        return fail_track(musics, job, index, "invalid_replacement");
    };
    match fs::remove_file(old_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return fail_track(musics, job, index, "cleanup_failed"),
    }
    job.tracks[index].state = "completed".into();
    job.tracks[index].error = None;
    job.current_title = None;
    save(musics, job).map(|_| ())
}

async fn commit_replacement(
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    musics: &Path,
    job: &mut Job,
    index: usize,
) -> Result<(), String> {
    let Some(replacement) = job.tracks[index].replacement_file_name.clone() else {
        return fail_track(musics, job, index, "metadata_failed");
    };
    let Some(path) = safe_musics_child(musics, &replacement) else {
        return fail_track(musics, job, index, "metadata_failed");
    };
    let valid = replacement_is_valid(app, shared, musics, &replacement, job.format).await;
    if !valid {
        let _ = fs::remove_file(&path);
        job.tracks[index].replacement_file_name = None;
        return fail_track(musics, job, index, "invalid_replacement");
    }
    let committed = (|| {
        let _guard = crate::file_lock::acquire_file_lock(
            &musics.join(".turkify-meta.json"),
            crate::file_lock::LockOwner::Rust,
            Duration::from_secs(10),
        )
        .ok()?;
        let mut record = read_track_meta_raw(musics)?;
        if record
            .get(&replacement)
            .filter(|entry| is_meta_entry(entry))
            .and_then(|entry| entry.get("libraryId"))
            .and_then(Value::as_str)
            == Some(job.tracks[index].library_id.as_str())
        {
            return Some(true);
        }
        let old = record
            .get(&job.tracks[index].old_file_name)
            .filter(|entry| is_meta_entry(entry))?
            .clone();
        if old.get("libraryId").and_then(Value::as_str)
            != Some(job.tracks[index].library_id.as_str())
        {
            return Some(false);
        }
        let mut updated = old.as_object().unwrap().clone();
        let mut previous = old
            .get("previousFileNames")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let old_name = Value::String(job.tracks[index].old_file_name.clone());
        if !previous.contains(&old_name) {
            previous.push(old_name);
        }
        updated.insert("previousFileNames".into(), Value::Array(previous));
        updated.insert("updatedAt".into(), json!(now_ms()));
        record.insert(replacement.clone(), Value::Object(updated));
        record.remove(&job.tracks[index].old_file_name);
        write_track_meta(musics, &record).ok()?;
        Some(true)
    })();
    if committed != Some(true) {
        let _ = fs::remove_file(&path);
        job.tracks[index].replacement_file_name = None;
        return fail_track(musics, job, index, "metadata_failed");
    }
    job.tracks[index].state = "metadata_committed".into();
    save(musics, job).map(|_| ())
}

fn choose_replacement_name(musics: &Path, old_name: &str, extension: &str) -> Option<String> {
    let extension = if extension.starts_with('.') {
        extension.to_lowercase()
    } else {
        format!(".{}", extension.to_lowercase())
    };
    let old_path = Path::new(old_name);
    let stem = old_path.file_stem().and_then(|value| value.to_str())?;
    for index in 0..10_000 {
        let suffix = if index == 0 {
            String::new()
        } else {
            format!(" ({})", index + 1)
        };
        let candidate = format!("{stem}{suffix}{extension}");
        if candidate != old_name && !musics.join(&candidate).exists() {
            return Some(candidate);
        }
    }
    None
}

/// Publishes `source` at `target` only when nothing is there yet. A hard link
/// claims the name atomically (`AlreadyExists` when taken); an exclusive
/// create + copy covers file systems without links. `fs::rename` would
/// silently replace a file that appeared after the name was chosen.
fn publish_no_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    match fs::hard_link(source, target) {
        Ok(()) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Err(error),
        Err(_) => {}
    }
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)?;
    let copied = fs::File::open(source)
        .and_then(|mut input| std::io::copy(&mut input, &mut output))
        .and_then(|_| output.sync_all());
    if let Err(error) = copied {
        drop(output);
        // This call created the file, so only this call may remove it.
        let _ = fs::remove_file(target);
        return Err(error);
    }
    Ok(())
}

async fn process_track(
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    musics: &Path,
    job: &mut Job,
    index: usize,
) -> Result<(), String> {
    if job.tracks[index].state == "metadata_committed" {
        return finish_metadata_committed(app, shared, musics, job, index).await;
    }
    if job.tracks[index].state == "replacement_ready" {
        commit_replacement(app, shared, musics, job, index).await?;
        if job.tracks[index].state == "metadata_committed" {
            return finish_metadata_committed(app, shared, musics, job, index).await;
        }
        return Ok(());
    }
    if let Some(record) = read_track_meta_raw(musics) {
        // The metadata already moved to the replacement (its state write was
        // lost, or a retry reset the track): the replacement is the master
        // copy, so finish the cleanup instead of skipping or re-downloading.
        let committed = job.tracks[index]
            .replacement_file_name
            .as_ref()
            .and_then(|replacement| record.get(replacement))
            .filter(|entry| is_meta_entry(entry))
            .and_then(|entry| entry.get("libraryId"))
            .and_then(Value::as_str)
            == Some(job.tracks[index].library_id.as_str());
        if committed {
            job.tracks[index].state = "metadata_committed".into();
            job.tracks[index].error = None;
            return finish_metadata_committed(app, shared, musics, job, index).await;
        }
        let valid = record
            .get(&job.tracks[index].old_file_name)
            .filter(|entry| is_meta_entry(entry))
            .and_then(|entry| entry.get("libraryId"))
            .and_then(Value::as_str)
            == Some(job.tracks[index].library_id.as_str());
        if !valid {
            job.tracks[index].state = "skipped".into();
            job.tracks[index].error = None;
            job.current_title = None;
            return save(musics, job).map(|_| ());
        }
    }
    let Some(old_path) = safe_musics_child(musics, &job.tracks[index].old_file_name) else {
        return fail_track(musics, job, index, "invalid_replacement");
    };
    match inspect_audio_file(app, &shared.coordinator, &old_path, None).await {
        Ok(info) if matches_audio_format(job.format, &info.codec, &info.ext) => {
            job.tracks[index].state = "skipped".into();
            job.tracks[index].error = None;
            job.current_title = None;
            return save(musics, job).map(|_| ());
        }
        Ok(_) => {}
        Err(_) => return fail_track(musics, job, index, "invalid_replacement"),
    }
    let staging = staging_dir(musics, &job.id, Some(&job.tracks[index].library_id))?;
    if let Some(replacement) = job.tracks[index].replacement_file_name.clone() {
        let recovered =
            replacement_is_valid(app, shared, musics, &replacement, job.format).await;
        if recovered {
            job.tracks[index].state = "replacement_ready".into();
            job.current_title = Some(job.tracks[index].title.clone());
            save(musics, job)?;
            remove_dir_with_retry(&staging);
            commit_replacement(app, shared, musics, job, index).await?;
            if job.tracks[index].state == "metadata_committed" {
                return finish_metadata_committed(app, shared, musics, job, index).await;
            }
            return Ok(());
        }
        job.tracks[index].replacement_file_name = None;
    }
    job.tracks[index].state = "downloading".into();
    job.tracks[index].error = None;
    job.current_title = Some(job.tracks[index].title.clone());
    save(musics, job)?;
    remove_dir_with_retry(&staging);
    fs::create_dir_all(&staging).map_err(|_| "invalid".to_string())?;
    let track = job.tracks[index].clone();
    let downloaded = async {
        let (_cancel, cancel) = watch::channel(false);
        let permit = shared
            .queue
            .acquire(true, cancel)
            .await
            .map_err(|_| "provider download failed".to_string())?;
        let result = download_tracked_audio(
            app,
            &shared.coordinator,
            &crate::playback_api::data_dir(&shared_root(musics)),
            &shared.python_cache,
            &track.origin,
            &track.external_id,
            &track.title,
            job.format,
            &staging,
        )
        .await;
        drop(permit);
        if result
            .as_ref()
            .is_err_and(|error| error == YOUTUBE_RATE_LIMITED)
        {
            shared.queue.pause_for(60_000);
        }
        result
    }
    .await;
    let downloaded = match downloaded {
        Ok(path) => path,
        Err(_) => {
            remove_dir_with_retry(&staging);
            return fail_track(musics, job, index, "download_failed");
        }
    };
    if !downloaded.starts_with(&staging) {
        return fail_track(musics, job, index, "download_failed");
    }
    let mut downloaded = downloaded;
    if job.format == AudioFormat::Aac {
        if let Some(cover) = read_track_meta_raw(musics)
            .and_then(|record| record.get(&track.old_file_name).cloned())
            .and_then(|entry| {
                entry
                    .get("coverFile")
                    .and_then(Value::as_str)
                    .filter(|cover| {
                        crate::transfer_peer::safe_cover_name(cover).as_deref() == Some(*cover)
                    })
                    .map(str::to_string)
            })
        {
            let cover = musics.join(cover);
            if cover.is_file() {
                match embed_cover_in_m4a(app, &shared.coordinator, &downloaded, &cover, None).await {
                    Ok(embedded) => {
                        if !embedded.starts_with(&staging) {
                            return fail_track(musics, job, index, "download_failed");
                        }
                        downloaded = embedded;
                    }
                    Err(_) => {
                        remove_dir_with_retry(&staging);
                        return fail_track(musics, job, index, "invalid_replacement");
                    }
                }
            }
        }
    }
    let valid = fs::metadata(&downloaded)
        .map(|stat| stat.is_file() && (MIN_BYTES..=MAX_BYTES).contains(&stat.len()))
        .unwrap_or(false)
        && inspect_audio_file(app, &shared.coordinator, &downloaded, None)
            .await
            .map(|info| matches_audio_format(job.format, &info.codec, &info.ext))
            .unwrap_or(false);
    if !valid {
        remove_dir_with_retry(&staging);
        return fail_track(musics, job, index, "invalid_replacement");
    }
    let extension = downloaded
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let mut published = false;
    for _ in 0..64 {
        let Some(replacement) = choose_replacement_name(musics, &track.old_file_name, extension)
        else {
            break;
        };
        let Some(target) = safe_musics_child(musics, &replacement) else {
            break;
        };
        // Intent hits disk first so a crash after the publish is recoverable.
        job.tracks[index].replacement_file_name = Some(replacement);
        if save(musics, job).is_err() {
            job.tracks[index].replacement_file_name = None;
            remove_dir_with_retry(&staging);
            return fail_track(musics, job, index, "invalid_replacement");
        }
        match publish_no_replace(&downloaded, &target) {
            Ok(()) => {
                published = true;
                break;
            }
            // Someone else took the name after it was chosen: their file is
            // left alone and the next free name is tried.
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                job.tracks[index].replacement_file_name = None;
            }
            Err(_) => break,
        }
    }
    if !published {
        job.tracks[index].replacement_file_name = None;
        remove_dir_with_retry(&staging);
        return fail_track(musics, job, index, "invalid_replacement");
    }
    remove_dir_with_retry(&staging);
    job.tracks[index].state = "replacement_ready".into();
    save(musics, job)?;
    commit_replacement(app, shared, musics, job, index).await?;
    if job.tracks[index].state == "metadata_committed" {
        return finish_metadata_committed(app, shared, musics, job, index).await;
    }
    Ok(())
}

fn shared_root(musics: &Path) -> PathBuf {
    if let Some(data) = std::env::var_os("TURKIFY_DATA_DIR")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
    {
        return data;
    }
    musics.parent().unwrap_or(musics).to_path_buf()
}

async fn finish(musics: &Path, id: Option<&str>) -> Result<Option<Job>, String> {
    let Some(mut job) = get_status(musics)? else {
        return Ok(None);
    };
    if id.is_some_and(|id| id != job.id) {
        return Ok(None);
    }
    job.state = "completed".into();
    job.current_title = None;
    save(musics, &mut job)?;
    if let Ok(staging) = staging_dir(musics, &job.id, None) {
        remove_dir_with_retry(&staging);
    }
    Ok(Some(job))
}

async fn run_job(app: AppHandle, shared: Arc<DownloadShared>, root: PathBuf, id: String) {
    let musics = crate::media::musics_dir(&root);
    let _run_guard = match crate::file_lock::acquire_file_lock(
        &musics.join(format!("{JOB_FILE}.run")),
        crate::file_lock::LockOwner::Rust,
        Duration::ZERO,
    ) {
        Ok(guard) => guard,
        Err(_) => {
            shared.codec_runs.lock().unwrap().remove(&id);
            return;
        }
    };
    let result = async {
        let mut job = get_status(&musics)?.ok_or("invalid".to_string())?;
        if job.id != id {
            return Err("invalid".to_string());
        }
        for index in 0..job.tracks.len() {
            if terminal(&job.tracks[index]) {
                continue;
            }
            if let Err(error) = process_track(&app, &shared, &musics, &mut job, index).await {
                // Transient track errors are isolated like the Node runner:
                // mark the track failed and continue with the rest. The job is
                // only completed after every track reached a terminal state.
                // After the metadata commit the replacement is the master copy;
                // `cleanup_failed` makes a retry resume at that stage.
                let code = if job.tracks[index].state == "metadata_committed" {
                    "cleanup_failed"
                } else {
                    "download_failed"
                };
                if fail_track(&musics, &mut job, index, code).is_err() {
                    return Err(error);
                }
            }
        }
        if job.tracks.iter().any(|track| !terminal(track)) {
            return Err("incomplete".to_string());
        }
        finish(&musics, Some(&id)).await?;
        Ok::<(), String>(())
    }
    .await;
    if result.is_err() {
        // Leave the job running: GET/retry can resume the unfinished tracks.
        // Marking it completed here would hide the incomplete work.
    }
    shared.codec_runs.lock().unwrap().remove(&id);
}

fn ensure_running(app: &AppHandle, shared: &Arc<DownloadShared>, root: &Path, id: &str) {
    if !shared.codec_runs.lock().unwrap().insert(id.to_string()) {
        return;
    }
    let app = app.clone();
    let shared = shared.clone();
    let root = root.to_path_buf();
    let id = id.to_string();
    tauri::async_runtime::spawn(run_job(app, shared, root, id));
}

pub async fn handle_codec_migration_request(
    request: Request<hyper::body::Incoming>,
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    if request.uri().path() != "/api/codec-migration" {
        return None;
    }
    let musics = crate::media::musics_dir(root);
    if request.method() == hyper::Method::GET {
        return Some(match get_status(&musics) {
            Ok(job) => {
                if let Some(job) = &job {
                    if job.state == "running" {
                        ensure_running(app, shared, root, &job.id);
                    }
                }
                let mut response =
                    response(StatusCode::OK, json!({"job":public_status(job.as_ref())}));
                response.headers_mut().insert(
                    http::header::CACHE_CONTROL,
                    http::HeaderValue::from_static("no-store"),
                );
                response
            }
            Err(_) => error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Dönüştürme kaydı okunamadı; hiçbir dosyaya dokunulmadı.",
            ),
        });
    }
    if request.method() != hyper::Method::POST {
        return None;
    }
    if let Some(rejection) = host_only_rejection(&request) {
        return Some(rejection);
    }
    let Ok(bytes) = request
        .into_body()
        .collect()
        .await
        .map(|body| body.to_bytes())
    else {
        return Some(error(StatusCode::BAD_REQUEST, "Geçersiz istek gövdesi."));
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return Some(error(StatusCode::BAD_REQUEST, "Geçersiz istek gövdesi."));
    };
    let action = body
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if action == "start" {
        let Ok(format) = parse_audio_format(
            body.get("format")
                .and_then(Value::as_str)
                .map(str::to_string),
        ) else {
            return Some(error(StatusCode::BAD_REQUEST, "Geçersiz ses formatı."));
        };
        let _start_guard = match crate::file_lock::acquire_file_lock(
            &musics.join(JOB_FILE),
            crate::file_lock::LockOwner::Rust,
            Duration::from_secs(10),
        ) {
            Ok(guard) => guard,
            Err(_) => {
                return Some(error(
                    StatusCode::CONFLICT,
                    "Başka bir format dönüştürme işlemi zaten devam ediyor.",
                ))
            }
        };
        return Some(match get_status(&musics) {
            Ok(Some(job)) if job.state == "running" => error(
                StatusCode::CONFLICT,
                "Başka bir format dönüştürme işlemi zaten devam ediyor.",
            ),
            Ok(_) => {
                let meta = ensure_library_ids(&musics);
                let files = fs::read_dir(&musics)
                    .map(|entries| {
                        entries
                            .filter_map(Result::ok)
                            .filter(|entry| {
                                entry
                                    .file_type()
                                    .map(|kind| kind.is_file())
                                    .unwrap_or(false)
                            })
                            .map(|entry| entry.file_name().to_string_lossy().into_owned())
                            .filter(|name| {
                                matches!(
                                    Path::new(name)
                                        .extension()
                                        .and_then(|value| value.to_str())
                                        .map(|value| value.to_lowercase())
                                        .unwrap_or_default()
                                        .as_str(),
                                    "mp3"
                                        | "m4a"
                                        | "aac"
                                        | "opus"
                                        | "ogg"
                                        | "oga"
                                        | "webm"
                                        | "wav"
                                        | "flac"
                                )
                            })
                            .collect::<HashSet<_>>()
                    })
                    .unwrap_or_default();
                let tracks = meta
                    .iter()
                    .filter(|(name, entry)| {
                        safe_file_name(name)
                            && files.contains(*name)
                            && entry.get("videoHeight").is_none()
                            && entry
                                .get("libraryId")
                                .and_then(Value::as_str)
                                .is_some_and(safe_component)
                            // `download_tracked_audio` knows the YouTube and
                            // Spotify roads only. An Instagram track would fail
                            // the job, so it is left alone and counted manual
                            // until that road exists.
                            && entry
                                .get("origin")
                                .and_then(Value::as_str)
                                .is_some_and(|origin| matches!(origin, "spotify" | "youtube"))
                            && entry.get("externalId").is_some()
                    })
                    .map(|(name, entry)| Track {
                        library_id: entry
                            .get("libraryId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .into(),
                        title: entry
                            .get("title")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .into(),
                        origin: entry
                            .get("origin")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .into(),
                        external_id: entry
                            .get("externalId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .into(),
                        old_file_name: name.clone(),
                        replacement_file_name: None,
                        state: "pending".into(),
                        error: None,
                    })
                    .collect::<Vec<_>>();
                let manual_count = files.len().saturating_sub(tracks.len()) as u64;
                let mut job = Job {
                    id: uuid::Uuid::new_v4().to_string(),
                    format,
                    state: "running".into(),
                    created_at: now_ms(),
                    updated_at: now_ms(),
                    manual_count,
                    tracks,
                    current_title: None,
                };
                match save(&musics, &mut job) {
                    Ok(_) => {
                        ensure_running(app, shared, root, &job.id);
                        response(
                            StatusCode::ACCEPTED,
                            json!({"job":public_status(Some(&job))}),
                        )
                    }
                    Err(_) => error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Dönüştürme başlatılamadı.",
                    ),
                }
            }
            Err(_) => error(StatusCode::CONFLICT, "Format dönüştürme kaydı okunamadı."),
        });
    }
    let id = body.get("id").and_then(Value::as_str).unwrap_or_default();
    if action == "retry" && !id.is_empty() {
        return Some(match get_status(&musics) {
            Ok(Some(mut job)) if job.id == id && job.state != "running" => {
                for track in &mut job.tracks {
                    if track.state == "failed" {
                        track.state = if track
                            .error
                            .as_ref()
                            .and_then(|error| error.get("code"))
                            .and_then(Value::as_str)
                            == Some("cleanup_failed")
                        {
                            "metadata_committed".into()
                        } else {
                            "pending".into()
                        };
                        track.error = None;
                    }
                }
                job.state = "running".into();
                job.current_title = None;
                match save(&musics, &mut job) {
                    Ok(_) => {
                        ensure_running(app, shared, root, id);
                        response(
                            StatusCode::ACCEPTED,
                            json!({"job":public_status(Some(&job))}),
                        )
                    }
                    Err(_) => error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Dönüştürme başlatılamadı.",
                    ),
                }
            }
            Ok(Some(job)) if job.id == id => error(
                StatusCode::CONFLICT,
                "Başka bir format dönüştürme işlemi zaten devam ediyor.",
            ),
            _ => error(StatusCode::CONFLICT, "Format dönüştürme kaydı okunamadı."),
        });
    }
    if action == "dismiss" && !id.is_empty() {
        return Some(match get_status(&musics) {
            Ok(Some(job)) if job.id == id && job.state == "running" => error(
                StatusCode::CONFLICT,
                "Başka bir format dönüştürme işlemi zaten devam ediyor.",
            ),
            Ok(Some(job)) if job.id == id => {
                if let Ok(staging) = staging_dir(&musics, &job.id, None) {
                    remove_dir_with_retry(&staging);
                }
                let _ = fs::remove_file(musics.join(JOB_FILE));
                response(StatusCode::OK, json!({"job":null}))
            }
            _ => error(StatusCode::CONFLICT, "Format dönüştürme kaydı okunamadı."),
        });
    }
    if action == "finish" && !id.is_empty() {
        return Some(match finish(&musics, Some(id)).await {
            Ok(job) => response(StatusCode::OK, json!({"job":public_status(job.as_ref())})),
            Err(_) => error(StatusCode::CONFLICT, "Format dönüştürme kaydı okunamadı."),
        });
    }
    Some(error(
        StatusCode::BAD_REQUEST,
        "Geçersiz dönüştürme işlemi.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "turkify-codec-migration-{name}-{}",
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn publish_never_replaces_an_existing_file() {
        let root = root("publish");
        let source = root.join("staged.opus");
        let target = root.join("song.opus");
        fs::write(&source, "replacement").unwrap();
        fs::write(&target, "user file").unwrap();

        let error = publish_no_replace(&source, &target).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&target).unwrap(), "user file");

        let free = root.join("song (2).opus");
        publish_no_replace(&source, &free).unwrap();
        assert_eq!(fs::read_to_string(&free).unwrap(), "replacement");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn traversal_ids_and_file_names_are_rejected() {
        assert!(!safe_component("../outside"));
        assert!(!safe_component("..\\outside"));
        assert!(!safe_component("a/b"));
        assert!(!safe_file_name("../outside"));
        assert!(!safe_file_name("..\\outside"));
        assert!(safe_component("b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a001"));
        assert!(safe_file_name("song.opus"));
    }

    #[test]
    fn staging_and_replacement_paths_stay_inside_musics() {
        let root = root("paths");
        let musics = root.join("Musics");
        let outside = root.join("outside");
        fs::create_dir_all(&musics).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let sentinel = outside.join("sentinel.txt");
        fs::write(&sentinel, "keep").unwrap();

        assert!(staging_dir(&musics, "../outside", None).is_err());
        assert!(staging_dir(&musics, "job", Some("../../outside")).is_err());
        assert!(valid_replacement_path(&musics, "../outside/sentinel.txt").is_none());
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), "keep");

        let valid = musics.join("ok.opus");
        fs::write(&valid, vec![0u8; MIN_BYTES as usize]).unwrap();
        assert_eq!(valid_replacement_path(&musics, "ok.opus"), Some(valid));
        let small = musics.join("small.opus");
        fs::write(&small, vec![0u8; 32]).unwrap();
        assert!(valid_replacement_path(&musics, "small.opus").is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn malicious_job_files_are_invalid_before_any_cleanup() {
        let root = root("job");
        let musics = root.join("Musics");
        fs::create_dir_all(&musics).unwrap();
        let outside = root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        let sentinel = outside.join("sentinel.txt");
        fs::write(&sentinel, "keep").unwrap();

        let job = json!({
            "version": 1,
            "id": "../outside",
            "format": "opus",
            "state": "running",
            "createdAt": 1,
            "updatedAt": 1,
            "tracks": [],
        });
        fs::write(musics.join(JOB_FILE), serde_json::to_vec(&job).unwrap()).unwrap();
        assert!(get_status(&musics).is_err());

        let job = json!({
            "version": 1,
            "id": "b3d1f0a2-4c77-4f0e-9a1b-77c2d9e5a004",
            "format": "opus",
            "state": "running",
            "createdAt": 1,
            "updatedAt": 1,
            "tracks": [{
                "libraryId": "../../outside",
                "title": "x",
                "origin": "youtube",
                "externalId": "youtube-x",
                "oldFileName": "x.mp3",
                "state": "pending"
            }],
        });
        fs::write(musics.join(JOB_FILE), serde_json::to_vec(&job).unwrap()).unwrap();
        assert!(get_status(&musics).is_err());
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), "keep");
        fs::remove_dir_all(root).unwrap();
    }
}