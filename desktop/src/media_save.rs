use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

use http_body_util::BodyExt;
use hyper::{Request, Response, StatusCode};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::download_api::{error, host_only_rejection, response};
use crate::download_support::{sanitize_download_file_name, unique_target_name};
use crate::media::ResponseBody;
use crate::remote_error::now_ms;

const MAX_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_CHUNKS: u64 = 2048;
const MAX_ACTIVE: usize = 64;
const MAX_STAGING: u64 = 2 * MAX_BYTES;
const STALE_MS: u64 = 30 * 60 * 1000;

#[derive(Clone)]
struct ChunkState {
    next: u64,
    touched_at: u64,
}

pub struct MediaSaveState {
    chunks: Mutex<HashMap<String, ChunkState>>,
}

impl MediaSaveState {
    pub fn new() -> Self {
        Self {
            chunks: Mutex::new(HashMap::new()),
        }
    }
}

fn allowed_extension(extension: &str) -> bool {
    const EXTENSIONS: &[&str] = &[
        ".mp3", ".mp2", ".m4a", ".opus", ".ogg", ".oga", ".spx", ".webm", ".wav", ".flac", ".aac",
        ".wma", ".aiff", ".aif", ".alac", ".amr", ".awb", ".mka", ".caf", ".ac3", ".dts", ".wv",
        ".ape", ".mpc", ".3ga", ".mp4", ".m4v", ".mkv", ".mov", ".3gp", ".3g2", ".ogv", ".avi",
        ".wmv", ".flv", ".f4v", ".ts", ".mts", ".m2ts", ".mpg", ".mpeg", ".m2v", ".vob", ".divx",
    ];
    EXTENSIONS.contains(&extension)
}

fn video_extension(extension: &str) -> bool {
    const EXTENSIONS: &[&str] = &[
        ".mp4", ".m4v", ".mkv", ".mov", ".3gp", ".3g2", ".ogv", ".avi", ".wmv", ".flv", ".f4v",
        ".ts", ".mts", ".m2ts", ".mpg", ".mpeg", ".m2v", ".vob", ".divx",
    ];
    EXTENSIONS.contains(&extension)
}

fn declared(request: &Request<hyper::body::Incoming>) -> Option<u64> {
    request
        .headers()
        .get(http::header::CONTENT_LENGTH)?
        .to_str()
        .ok()?
        .parse::<u64>()
        .ok()
}

fn param(request: &Request<hyper::body::Incoming>, name: &str) -> String {
    url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.trim().to_string())
        .unwrap_or_default()
}

fn parse_name_metadata(name: &str, extension: &str) -> (String, String, String) {
    let stem = name
        .strip_suffix(extension)
        .unwrap_or(name)
        .replace('_', " ");
    let stem = stem.split_whitespace().collect::<Vec<_>>().join(" ");
    let stem = regex::Regex::new(r"^\d{1,3}[\s._-]+")
        .unwrap()
        .replace(&stem, "")
        .to_string();
    let parts = stem.split(" - ").collect::<Vec<_>>();
    if parts.len() >= 3 {
        (parts[2..].join(" - "), parts[0].into(), parts[1].into())
    } else if parts.len() == 2 {
        (parts[1].into(), parts[0].into(), String::new())
    } else {
        (
            if stem.is_empty() {
                "Bilinmeyen Parça".into()
            } else {
                stem
            },
            String::new(),
            String::new(),
        )
    }
}

fn save_meta(musics: &Path, name: &str, extension: &str) {
    let (title, artist, album) = parse_name_metadata(name, extension);
    let _guard = crate::file_lock::acquire_file_lock(
        &musics.join(".turkify-meta.json"),
        crate::file_lock::LockOwner::Rust,
        std::time::Duration::from_secs(10),
    );
    let Some(mut record) = crate::track_meta::read_track_meta_raw(musics) else {
        return;
    };
    let mut entry = serde_json::Map::new();
    entry.insert(
        "title".into(),
        json!(if title.is_empty() {
            name.strip_suffix(extension).unwrap_or(name)
        } else {
            &title
        }),
    );
    entry.insert("artist".into(), json!(artist));
    entry.insert("album".into(), json!(album));
    entry.insert("video".into(), json!(true));
    entry.insert("updatedAt".into(), json!(now_ms()));
    record.insert(name.into(), Value::Object(entry));
    let _ = crate::track_meta::write_track_meta(musics, &record);
}

fn finalize(
    desired: &str,
    extension: &str,
    target: &Path,
    name: String,
    written: u64,
    video: bool,
    musics: &Path,
) -> Response<ResponseBody> {
    if name != desired {
        if fs::metadata(musics.join(desired))
            .map(|stat| stat.is_file() && stat.len() == written)
            .unwrap_or(false)
        {
            let _ = fs::remove_file(target);
            return response(
                StatusCode::OK,
                json!({"saved":false,"skipped":true,"name":desired}),
            );
        }
    }
    if video && !video_extension(extension) {
        save_meta(musics, &name, extension);
    }
    response(
        StatusCode::OK,
        json!({"saved":true,"skipped":false,"name":name}),
    )
}

enum StreamError {
    TooLarge,
    Io(io::Error),
}

async fn stream_body(
    body: hyper::body::Incoming,
    file: &mut fs::File,
    initial: u64,
    cap: u64,
) -> Result<u64, StreamError> {
    let mut body = body;
    let mut written = 0u64;
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|error| StreamError::Io(io::Error::other(error)))?;
        let Some(data) = frame.data_ref() else {
            continue;
        };
        written += data.len() as u64;
        if initial + written > cap {
            return Err(StreamError::TooLarge);
        }
        file.write_all(data).map_err(StreamError::Io)?;
    }
    Ok(written)
}

fn exclusive(musics: &Path, desired: &str) -> io::Result<(String, fs::File)> {
    for _ in 0..64 {
        let name = unique_target_name(musics, desired);
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(musics.join(&name))
        {
            Ok(file) => return Ok((name, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "Dosya adı ayrılamadı",
    ))
}

fn clean_staging(state: &MediaSaveState, staging: &Path, keep: &str) -> u64 {
    let cutoff = now_ms().saturating_sub(STALE_MS);
    let mut live_ids = std::collections::HashSet::new();
    let mut total = 0u64;
    if let Ok(entries) = fs::read_dir(staging) {
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            let Ok(stat) = entry.metadata() else { continue };
            if !stat.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let id = name.strip_suffix(".part").map(str::to_string);
            let modified = stat
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_millis() as u64)
                .unwrap_or(0);
            if modified < cutoff {
                if let Some(id) = id {
                    state.chunks.lock().unwrap().remove(&id);
                }
                let _ = fs::remove_file(path);
                continue;
            }
            if let Some(id) = id {
                live_ids.insert(id);
            }
            total += stat.len();
        }
    }
    state.chunks.lock().unwrap().retain(|id, entry| {
        id == keep || live_ids.contains(id) || now_ms().saturating_sub(entry.touched_at) <= STALE_MS
    });
    total
}

pub async fn handle_media_save_request(
    request: Request<hyper::body::Incoming>,
    _app: &AppHandle,
    state: &Arc<MediaSaveState>,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    if request.uri().path() != "/api/media/save" || request.method() != hyper::Method::POST {
        return None;
    }
    if let Some(rejection) = host_only_rejection(&request) {
        return Some(rejection);
    }
    let host = request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if let Some(origin) = request
        .headers()
        .get(http::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    {
        if origin != format!("http://{host}") && origin != format!("https://{host}") {
            return Some(error(StatusCode::FORBIDDEN, "Yetkisiz CSRF isteği."));
        }
    }
    let raw_name = param(&request, "name");
    if raw_name.is_empty() {
        return Some(error(StatusCode::BAD_REQUEST, "Dosya adı gerekli."));
    }
    let extension = Path::new(&raw_name)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if !allowed_extension(&extension) {
        return Some(error(StatusCode::BAD_REQUEST, "Desteklenmeyen dosya türü."));
    }
    let stem = sanitize_download_file_name(&raw_name[..raw_name.len() - extension.len()], 80);
    let desired = format!("{stem}{extension}");
    let declared = declared(&request);
    if declared.is_some_and(|bytes| bytes > MAX_BYTES) {
        return Some(error(StatusCode::PAYLOAD_TOO_LARGE, "Dosya çok büyük."));
    }
    let musics = crate::media::musics_dir(root);
    if let Err(io_error) = fs::create_dir_all(&musics) {
        return Some(error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Klasöre yazılamadı: {io_error}"),
        ));
    }
    let upload_id = param(&request, "uploadId");
    let video = param(&request, "video") == "1";
    let indices = param_name_indices(&request);
    let body = request.into_body();
    let result = if upload_id.is_empty() {
        save_single(body, &musics, &desired, &extension, video).await
    } else {
        save_chunk(
            body, &musics, &desired, &extension, video, &upload_id, &indices, declared, state,
        )
        .await
    };
    Some(result.unwrap_or_else(|io_error| {
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!(
                "Klasöre yazılamadı: {}",
                io_error.to_string().chars().take(200).collect::<String>()
            ),
        )
    }))
}

fn param_name_indices(request: &Request<hyper::body::Incoming>) -> (String, String) {
    (param(request, "chunkIndex"), param(request, "totalChunks"))
}

async fn save_single(
    body: hyper::body::Incoming,
    musics: &Path,
    desired: &str,
    extension: &str,
    video: bool,
) -> io::Result<Response<ResponseBody>> {
    let (name, mut file) = exclusive(musics, desired)?;
    let target = musics.join(&name);
    let written = match stream_body(body, &mut file, 0, MAX_BYTES).await {
        Ok(written) => written,
        Err(StreamError::TooLarge) => {
            let _ = fs::remove_file(&target);
            return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "Dosya çok büyük."));
        }
        Err(StreamError::Io(error)) => {
            let _ = fs::remove_file(&target);
            return Err(error);
        }
    };
    if written == 0 {
        let _ = fs::remove_file(&target);
        return Ok(error(StatusCode::BAD_REQUEST, "Dosya boş olamaz."));
    }
    Ok(finalize(
        desired, extension, &target, name, written, video, musics,
    ))
}

async fn save_chunk(
    body: hyper::body::Incoming,
    musics: &Path,
    desired: &str,
    extension: &str,
    video: bool,
    upload_id: &str,
    indices: &(String, String),
    declared: Option<u64>,
    state: &Arc<MediaSaveState>,
) -> io::Result<Response<ResponseBody>> {
    if !regex::Regex::new(r"^[a-zA-Z0-9_-]{4,64}$")
        .unwrap()
        .is_match(upload_id)
    {
        return Ok(error(StatusCode::BAD_REQUEST, "Geçersiz yükleme kimliği."));
    }
    let index = indices.0.parse::<u64>().ok();
    let total = indices.1.parse::<u64>().ok();
    let (Some(index), Some(total)) = (index, total) else {
        return Ok(error(StatusCode::BAD_REQUEST, "Geçersiz parça bilgisi."));
    };
    if total < 1 || total > MAX_CHUNKS || index >= total {
        return Ok(error(StatusCode::BAD_REQUEST, "Geçersiz parça bilgisi."));
    }
    let staging = musics.join(".upload-chunks");
    fs::create_dir_all(&staging)?;
    let part = staging.join(format!("{upload_id}.part"));
    let live_bytes = clean_staging(state, &staging, upload_id);
    if index == 0
        && !state.chunks.lock().unwrap().contains_key(upload_id)
        && state.chunks.lock().unwrap().len() >= MAX_ACTIVE
    {
        return Ok(error(
            StatusCode::TOO_MANY_REQUESTS,
            "Aynı anda çok fazla yükleme var.",
        ));
    }
    let replaced = if index == 0 {
        fs::metadata(&part).map(|stat| stat.len()).unwrap_or(0)
    } else {
        0
    };
    if index == 0 {
        let _ = fs::remove_file(&part);
        state.chunks.lock().unwrap().insert(
            upload_id.into(),
            ChunkState {
                next: 0,
                touched_at: now_ms(),
            },
        );
    }
    if state
        .chunks
        .lock()
        .unwrap()
        .get(upload_id)
        .map(|entry| entry.next)
        != Some(index)
    {
        return Ok(error(StatusCode::CONFLICT, "Parça sırası uyuşmuyor."));
    }
    if declared.is_some_and(|bytes| {
        live_bytes.saturating_sub(replaced).saturating_add(bytes) > MAX_STAGING
    }) {
        state.chunks.lock().unwrap().remove(upload_id);
        let _ = fs::remove_file(&part);
        return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "Yükleme alanı doldu."));
    }
    let existing = fs::metadata(&part).map(|stat| stat.len()).unwrap_or(0);
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(index == 0)
        .append(index != 0)
        .open(&part)?;
    let written = match stream_body(body, &mut file, existing, MAX_BYTES).await {
        Ok(written) => written,
        Err(StreamError::TooLarge) => {
            state.chunks.lock().unwrap().remove(upload_id);
            let _ = fs::remove_file(&part);
            return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "Dosya çok büyük."));
        }
        Err(StreamError::Io(error)) => {
            state.chunks.lock().unwrap().remove(upload_id);
            let _ = fs::remove_file(&part);
            return Err(error);
        }
    };
    if declared.is_none()
        && live_bytes.saturating_sub(replaced).saturating_add(written) > MAX_STAGING
    {
        state.chunks.lock().unwrap().remove(upload_id);
        let _ = fs::remove_file(&part);
        return Ok(error(StatusCode::PAYLOAD_TOO_LARGE, "Yükleme alanı doldu."));
    }
    if index + 1 < total {
        state.chunks.lock().unwrap().insert(
            upload_id.into(),
            ChunkState {
                next: index + 1,
                touched_at: now_ms(),
            },
        );
        return Ok(response(
            StatusCode::OK,
            json!({"saved":false,"skipped":false,"partial":true,"chunkIndex":index}),
        ));
    }
    state.chunks.lock().unwrap().remove(upload_id);
    let total_written = fs::metadata(&part).map(|stat| stat.len()).unwrap_or(0);
    if total_written == 0 {
        let _ = fs::remove_file(&part);
        return Ok(error(StatusCode::BAD_REQUEST, "Dosya boş olamaz."));
    }
    if fs::metadata(musics.join(desired))
        .map(|stat| stat.is_file() && stat.len() == total_written)
        .unwrap_or(false)
    {
        let _ = fs::remove_file(&part);
        return Ok(response(
            StatusCode::OK,
            json!({"saved":false,"skipped":true,"name":desired}),
        ));
    }
    let (name, mut target_file) = exclusive(musics, desired)?;
    let target = musics.join(&name);
    let copy_result = (|| -> io::Result<()> {
        let mut source = fs::File::open(&part)?;
        io::copy(&mut source, &mut target_file)?;
        Ok(())
    })();
    let _ = fs::remove_file(&part);
    if let Err(io_error) = copy_result {
        let _ = fs::remove_file(&target);
        return Err(io_error);
    }
    Ok(finalize(
        desired,
        extension,
        &target,
        name,
        total_written,
        video,
        musics,
    ))
}
