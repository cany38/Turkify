use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use serde_json::{json, Map, Value};
use tauri::AppHandle;
use tokio::sync::{watch, Mutex as AsyncMutex};

use crate::download_coordinator::DownloadCoordinator;
use crate::media_cache::{instagram_key, youtube_key, MediaEntry};
use crate::playback_api::{pick_best_candidate, AudioFormat, YoutubeCandidate};
use crate::process_api::CommandResult;
use crate::remote_error::now_ms;
use crate::ytdlp_worker::{Progress, Role, WorkerError};

pub const EXTRACT_TIMEOUT_MS: u64 = 60_000;
pub const SEARCH_TIMEOUT_MS: u64 = 40_000;
pub const SELECT_TIMEOUT_MS: u64 = 20_000;

pub fn video_watch_url(video_id: &str) -> String {
    format!("https://www.youtube.com/watch?v={video_id}")
}

pub fn base_params(root: &Path, fallback: bool, use_cookies: bool) -> Value {
    let cookies = if use_cookies {
        crate::playback_api::cookies_path_for(root)
    } else {
        None
    };
    json!({
        "cookiesPath": cookies,
        "denoPath": crate::playback_api::deno_path_for_worker(),
        "fallback": fallback,
    })
}

fn audio_probe_selectors() -> Value {
    let mut map = Map::new();
    map.insert("opus".to_string(), json!(AudioFormat::Opus.probe_selector()));
    map.insert("aac".to_string(), json!(AudioFormat::Aac.probe_selector()));
    Value::Object(map)
}

fn audio_stream_selectors() -> Value {
    let mut map = Map::new();
    for format in [AudioFormat::Opus, AudioFormat::Aac] {
        let selector = format.stream_selector();
        map.insert(selector.to_string(), json!(selector));
    }
    Value::Object(map)
}

pub async fn worker_call(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    python_cache: &AsyncMutex<Option<String>>,
    role: Role,
    method: &str,
    params: Value,
    timeout_ms: u64,
    cancel: Option<watch::Receiver<bool>>,
    progress: Option<Progress>,
) -> Result<Value, WorkerError> {
    let python = crate::download_support::python_bin(app, coordinator, python_cache).await;
    let result = coordinator
        .workers
        .call(app, &python, role, method, params, timeout_ms, cancel, progress)
        .await;
    if let Err(WorkerError::Remote(message)) = &result {
        coordinator.note_youtube_failure(message);
        if crate::download_coordinator::is_youtube_bot_check(message) {
            let _ = coordinator
                .workers
                .call(
                    app,
                    &python,
                    Role::Interactive,
                    "reset_session",
                    json!({}),
                    5_000,
                    None,
                    None,
                )
                .await;
        }
    }
    result
}

fn canonical_key(target: &str, info: &Value) -> Option<String> {
    if let Some(link) = crate::instagram::parse_instagram_url(target) {
        return Some(instagram_key(&link.shortcode));
    }
    info.get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(youtube_key)
}

fn probe_lines_from(value: &Value) -> HashMap<String, Option<String>> {
    let mut lines = HashMap::new();
    if let Some(map) = value.get("probeLines").and_then(Value::as_object) {
        for (name, line) in map {
            lines.insert(name.clone(), line.as_str().map(str::to_string));
        }
    }
    lines
}

fn streams_from(value: &Value) -> HashMap<String, Value> {
    let mut streams = HashMap::new();
    if let Some(map) = value.get("streams").and_then(Value::as_object) {
        for (name, stream) in map {
            streams.insert(name.clone(), stream.clone());
        }
    }
    streams
}

pub async fn extract_into_cache(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    python_cache: &AsyncMutex<Option<String>>,
    root: &Path,
    target: &str,
    alias: Option<&str>,
    fallback: bool,
    use_cookies: bool,
) -> Result<MediaEntry, WorkerError> {
    let started = now_ms();
    let mut params = base_params(root, fallback, use_cookies);
    params["target"] = json!(target);
    params["probeSelectors"] = audio_probe_selectors();
    params["streamSelectors"] = audio_stream_selectors();
    let value = worker_call(
        app,
        coordinator,
        python_cache,
        Role::Interactive,
        "extract",
        params,
        EXTRACT_TIMEOUT_MS,
        None,
        None,
    )
    .await?;
    let info = value.get("info").cloned().unwrap_or(Value::Null);
    let key = canonical_key(target, &info).ok_or_else(|| {
        WorkerError::Remote("yt-dlp medya kimliğini döndürmedi.".to_string())
    })?;
    let entry = coordinator
        .media
        .put(&key, info, probe_lines_from(&value), streams_from(&value));
    if let Some(alias) = alias {
        coordinator.media.alias(alias, &key);
    }
    if let Some(query) = target.strip_prefix("ytsearch1:") {
        coordinator
            .media
            .alias(&crate::media_cache::search_key(query), &key);
    }
    crate::playback_api::timing_log(
        root,
        &format!(
            "extract key={key} extract_ms={} cache_hit=false",
            now_ms().saturating_sub(started)
        ),
    );
    Ok(entry)
}

pub fn stream_url(entry: &MediaEntry, selector: &str) -> Option<String> {
    entry.streams.get(selector)?.get("url")?.as_str().map(str::to_string)
}

pub fn stream_error(entry: &MediaEntry, selector: &str) -> Option<String> {
    entry.streams.get(selector)?.get("error")?.as_str().map(str::to_string)
}

pub async fn select_stream(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    python_cache: &AsyncMutex<Option<String>>,
    root: &Path,
    entry: &MediaEntry,
    selector: &str,
) -> Result<Value, WorkerError> {
    let mut params = base_params(root, false, false);
    params["info"] = entry.info.clone();
    params["formatSelector"] = json!(selector);
    let value = worker_call(
        app,
        coordinator,
        python_cache,
        Role::Interactive,
        "select",
        params,
        SELECT_TIMEOUT_MS,
        None,
        None,
    )
    .await?;
    Ok(value.get("stream").cloned().unwrap_or(Value::Null))
}

fn is_video_id(value: &str) -> bool {
    value.len() == 11
        && value.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '-' || character == '_'
        })
}

fn candidates_from_search(value: &Value) -> Vec<YoutubeCandidate> {
    let mut candidates = Vec::new();
    let entries = value.get("entries").and_then(Value::as_array);
    for entry in entries.into_iter().flatten() {
        let Some(id) = entry.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !is_video_id(id) {
            continue;
        }
        candidates.push(YoutubeCandidate {
            id: id.to_string(),
            duration: entry
                .get("duration")
                .and_then(Value::as_f64)
                .filter(|seconds| *seconds > 0.0)
                .map(|seconds| seconds.round() as i64),
            title: entry.get("title").and_then(Value::as_str).map(str::to_string),
            channel: entry
                .get("uploader")
                .and_then(Value::as_str)
                .map(str::to_string),
        });
    }
    candidates
}

pub async fn search_flat(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    python_cache: &AsyncMutex<Option<String>>,
    root: &Path,
    query: &str,
    count: u64,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<Vec<YoutubeCandidate>, WorkerError> {
    let mut params = base_params(root, false, true);
    params["query"] = json!(query);
    params["count"] = json!(count);
    let value = worker_call(
        app,
        coordinator,
        python_cache,
        Role::Interactive,
        "search_flat",
        params,
        SEARCH_TIMEOUT_MS,
        cancel,
        None,
    )
    .await?;
    Ok(candidates_from_search(&value))
}

pub async fn download_media(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    python_cache: &AsyncMutex<Option<String>>,
    root: &Path,
    target: &str,
    mut params: Value,
    timeout_ms: u64,
    cancel: Option<watch::Receiver<bool>>,
    progress: Option<Progress>,
) -> Result<Value, WorkerError> {
    let key = crate::playback_api::cache_key_for(target);
    if let Some(entry) = key.as_ref().and_then(|key| coordinator.media.get(key)) {
        let started = now_ms();
        params["info"] = entry.info;
        let outcome = worker_call(
            app,
            coordinator,
            python_cache,
            Role::Download,
            "download",
            params.clone(),
            timeout_ms,
            cancel.clone(),
            progress.clone(),
        )
        .await;
        match outcome {
            Err(WorkerError::Remote(message)) if stale_stream_error(&message) => {
                let stale = key.clone().unwrap_or_default();
                coordinator.media.invalidate(&stale);
                crate::playback_api::timing_log(
                    root,
                    &format!("media stale key={stale} action=re-extract"),
                );
                if let Some(object) = params.as_object_mut() {
                    object.remove("info");
                }
            }
            other => {
                crate::playback_api::timing_log(
                    root,
                    &format!("download cache_hit=true download_ms={}", now_ms().saturating_sub(started)),
                );
                return other;
            }
        }
    }
    params["target"] = json!(target);
    let started = now_ms();
    let outcome = worker_call(
        app,
        coordinator,
        python_cache,
        Role::Download,
        "download_direct",
        params,
        timeout_ms,
        cancel,
        progress,
    )
    .await;
    crate::playback_api::timing_log(
        root,
        &format!("download cache_hit=false download_ms={}", now_ms().saturating_sub(started)),
    );
    outcome
}

pub async fn warm_up(app: &AppHandle, shared: &crate::download_api::DownloadShared) {
    let _ = worker_call(
        app,
        &shared.coordinator,
        &shared.python_cache,
        Role::Interactive,
        "ping",
        json!({}),
        20_000,
        None,
        None,
    )
    .await;
}

fn stale_stream_error(message: &str) -> bool {
    let lower = message.to_lowercase();
    lower.contains("http error 403")
        || lower.contains("http error 410")
        || lower.contains("forbidden")
}

pub fn command_result(outcome: Result<Value, WorkerError>) -> CommandResult {
    match outcome {
        Ok(_) => CommandResult {
            code: Some(0),
            ..Default::default()
        },
        Err(WorkerError::Timeout) => CommandResult {
            timed_out: true,
            ..Default::default()
        },
        Err(WorkerError::Cancelled) => CommandResult {
            aborted: true,
            ..Default::default()
        },
        Err(error) => CommandResult {
            code: Some(1),
            stderr: error.to_string(),
            ..Default::default()
        },
    }
}

pub async fn resolve_video_id(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    python_cache: &AsyncMutex<Option<String>>,
    root: &Path,
    title: &str,
    artist: &str,
    expected_duration: Option<u64>,
    cancel: Option<watch::Receiver<bool>>,
) -> Option<String> {
    let started = now_ms();
    if let Some(id) =
        crate::playback_api::innertube_video_id(title, artist, expected_duration).await
    {
        crate::playback_api::timing_log(
            root,
            &format!("match match_ms={} source=innertube", now_ms().saturating_sub(started)),
        );
        return Some(id);
    }
    let count = if expected_duration.is_some() { 5 } else { 1 };
    for query in crate::playback_api::youtube_queries(title, artist) {
        let candidates = match search_flat(
            app,
            coordinator,
            python_cache,
            root,
            &query,
            count,
            cancel.clone(),
        )
        .await
        {
            Ok(candidates) => candidates,
            Err(WorkerError::Cancelled) => return None,
            Err(_) => continue,
        };
        if let Some(best) = pick_best_candidate(&candidates, expected_duration, &query) {
            return Some(best.id.clone());
        }
    }
    None
}
