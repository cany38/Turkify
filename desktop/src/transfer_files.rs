use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use futures_util::StreamExt;
use serde_json::{Map, Value};
use tokio::sync::watch;

use crate::transfer_merge::update_meta_entry;
use crate::transfer_peer::{fetch, http_error, RemoteTrack};
use crate::transfer_state::TransferState;

pub fn partial_name(target: &Path) -> PathBuf {
    target.with_file_name(format!(
        "{}.part-{}-{}",
        target.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id(),
        uuid::Uuid::new_v4()
    ))
}

pub fn sweep_partials(musics: &Path) -> usize {
    let pattern = regex::Regex::new(
        r"(?i)\.part-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    )
    .unwrap();
    let mut removed = 0;
    if let Ok(entries) = fs::read_dir(musics) {
        for entry in entries.filter_map(Result::ok) {
            if pattern.is_match(&entry.file_name().to_string_lossy())
                && fs::remove_file(entry.path()).is_ok()
            {
                removed += 1;
            }
        }
    }
    removed
}

fn max_bytes(file_name: &str) -> u64 {
    let extension = Path::new(file_name)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if matches!(
        extension.as_str(),
        ".mp4" | ".m4v" | ".webm" | ".mkv" | ".mov"
    ) {
        4096 * 1024 * 1024
    } else {
        200 * 1024 * 1024
    }
}

async fn write_response(
    response: reqwest::Response,
    target: &Path,
    limit: u64,
    mut cancel: watch::Receiver<bool>,
) -> Result<(), String> {
    let mut stream = response.bytes_stream();
    let mut file = fs::File::create(target).map_err(|error| error.to_string())?;
    let mut written = 0u64;
    loop {
        let next = tokio::select! {
            next = stream.next() => next,
            _ = cancel.changed() => return Err("This operation was aborted".into()),
        };
        let Some(chunk) = next else { break };
        let chunk = chunk.map_err(|error| error.to_string())?;
        written += chunk.len() as u64;
        if written > limit {
            return Err("Dosya cok buyuk.".into());
        }
        file.write_all(&chunk).map_err(|error| error.to_string())?;
    }
    if written == 0 {
        return Err("Bos dosya.".into());
    }
    Ok(())
}

fn write_meta(track: &RemoteTrack, cover: Option<String>, musics: &Path) {
    let extension = Path::new(&track.file_name)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    let stem = &track.file_name[..track.file_name.len() - extension.len()];
    let _guard = crate::file_lock::acquire_file_lock(
        &musics.join(".turkify-meta.json"),
        crate::file_lock::LockOwner::Rust,
        std::time::Duration::from_secs(10),
    );
    let Some(mut record) = crate::track_meta::read_track_meta_raw(musics) else {
        return;
    };
    let mut entry = Map::new();
    entry.insert(
        "title".into(),
        Value::String(
            track
                .title
                .as_deref()
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .unwrap_or(stem)
                .to_string(),
        ),
    );
    entry.insert(
        "artist".into(),
        Value::String(
            track
                .artist
                .as_deref()
                .map(str::trim)
                .unwrap_or_default()
                .to_string(),
        ),
    );
    entry.insert(
        "album".into(),
        Value::String(
            track
                .album
                .as_deref()
                .map(str::trim)
                .unwrap_or_default()
                .to_string(),
        ),
    );
    if let Some(origin) = &track.origin {
        entry.insert("origin".into(), Value::String(origin.clone()));
    }
    if let Some(cover) = cover {
        entry.insert("coverFile".into(), Value::String(cover));
    }
    if let Some(external) = &track.external_id {
        entry.insert("externalId".into(), Value::String(external.clone()));
    }
    if let Some(library) = &track.library_id {
        entry.insert("libraryId".into(), Value::String(library.clone()));
    }
    entry.insert(
        "updatedAt".into(),
        serde_json::json!(crate::remote_error::now_ms()),
    );
    record.insert(track.file_name.clone(), Value::Object(entry));
    let _ = crate::track_meta::write_track_meta(musics, &record);
}

async fn pull_cover(
    state: &TransferState,
    device_url: &str,
    token: Option<&str>,
    cover: &str,
    musics: &Path,
    cancel: watch::Receiver<bool>,
) -> Result<Option<String>, String> {
    let target = musics.join(cover);
    if fs::metadata(&target)
        .map(|stat| stat.is_file() && stat.len() > 0)
        .unwrap_or(false)
    {
        return Ok(Some(cover.into()));
    }
    let response = fetch(
        state,
        &format!(
            "{device_url}/api/media?f={}",
            crate::download_support::encode_uri_component(cover)
        ),
        token,
        cancel.clone(),
        None,
    )
    .await?;
    if matches!(response.status().as_u16(), 404 | 410) {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(format!(
            "Kapak alinamadi (HTTP {}).",
            response.status().as_u16()
        ));
    }
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    if *cancel.borrow() {
        return Err("This operation was aborted".into());
    }
    if bytes.is_empty() || bytes.len() > 5 * 1024 * 1024 {
        return Ok(None);
    }
    let temporary = partial_name(&target);
    let _writer = state.writer();
    let result = (|| {
        fs::write(&temporary, &bytes)?;
        fs::rename(&temporary, &target)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        return Err(error.to_string());
    }
    Ok(Some(cover.into()))
}

pub async fn copy_one(
    state: &TransferState,
    device_url: &str,
    token: Option<&str>,
    track: &RemoteTrack,
    musics: &Path,
    cancel: watch::Receiver<bool>,
) -> Result<(), String> {
    let response = fetch(
        state,
        &format!(
            "{device_url}/api/media?f={}",
            crate::download_support::encode_uri_component(&track.file_name)
        ),
        token,
        cancel.clone(),
        None,
    )
    .await?;
    if !response.status().is_success() {
        return Err(http_error(response).await);
    }
    let limit = max_bytes(&track.file_name);
    if response.content_length().is_some_and(|size| size > limit) {
        return Err("Dosya cok buyuk.".into());
    }
    fs::create_dir_all(musics).map_err(|error| error.to_string())?;
    let target = musics.join(&track.file_name);
    let temporary = partial_name(&target);
    let _writer = state.writer();
    let result = async {
        write_response(response, &temporary, limit, cancel.clone()).await?;
        let cover = match &track.cover_file {
            Some(cover) => pull_cover(state, device_url, token, cover, musics, cancel).await?,
            None => None,
        };
        write_meta(track, cover, musics);
        fs::rename(&temporary, &target).map_err(|error| error.to_string())
    }
    .await;
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(())
}

pub async fn heal_covers(
    state: &TransferState,
    device_url: &str,
    token: Option<&str>,
    remote: &[RemoteTrack],
    musics: &Path,
    cancel: watch::Receiver<bool>,
) {
    let meta = crate::track_meta::read_track_meta(musics);
    for track in remote {
        if *cancel.borrow() {
            break;
        }
        let Some(cover) = &track.cover_file else {
            continue;
        };
        if meta
            .get(&track.file_name)
            .and_then(|record| record.get("coverFile"))
            .is_some()
            || !meta.contains_key(&track.file_name)
        {
            continue;
        }
        let Ok(Some(cover)) =
            pull_cover(state, device_url, token, cover, musics, cancel.clone()).await
        else {
            continue;
        };
        let _ = update_meta_entry(musics, &track.file_name, |entry| {
            entry.insert("coverFile".into(), Value::String(cover));
            entry.insert(
                "updatedAt".into(),
                serde_json::json!(crate::remote_error::now_ms()),
            );
            true
        });
    }
}

pub async fn reachable(
    state: &TransferState,
    device_url: &str,
    cancel: watch::Receiver<bool>,
) -> bool {
    fetch(
        state,
        &format!("{device_url}/api/server"),
        None,
        cancel,
        Some(4_000),
    )
    .await
    .is_ok()
}
