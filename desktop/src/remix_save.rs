use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use http_body_util::BodyExt;
use hyper::{Request, Response, StatusCode};
use serde_json::json;
use tauri::AppHandle;
use tokio::sync::watch;

use crate::download_api::{error, host_only_rejection, response, DownloadShared};
use crate::download_support::{sanitize_download_file_name, unique_target_name};
use crate::media::ResponseBody;
use crate::process_api::{run_cancellable_command, ChildPurpose};
use crate::remote_error::now_ms;
use crate::settings_api::{check_download_dir, read_download_dir};

const MAX_BYTES: u64 = 600 * 1024 * 1024;
const CHUNK_MAX: u64 = 8 * 1024 * 1024;
const TTL: u64 = 30 * 60 * 1000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Container {
    Wav,
    Mp3,
    Aac,
}

impl Container {
    fn extension(self) -> &'static str {
        match self {
            Self::Wav => ".wav",
            Self::Mp3 => ".mp3",
            Self::Aac => ".m4a",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Mp3 => "mp3",
            Self::Aac => "aac",
        }
    }
}

#[derive(Clone)]
struct MultipartUpload {
    name: String,
    dir: PathBuf,
    stem: String,
    total: u64,
    count: u64,
    format: Container,
    updated_at: u64,
}

pub struct RemixState {
    uploads: Mutex<HashMap<String, MultipartUpload>>,
}

impl RemixState {
    pub fn new() -> Self {
        Self {
            uploads: Mutex::new(HashMap::new()),
        }
    }
}

fn param(request: &Request<hyper::body::Incoming>, name: &str) -> String {
    url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.trim().to_string())
        .unwrap_or_default()
}

fn parse_container(request: &Request<hyper::body::Incoming>, extension: &str) -> Option<Container> {
    let raw = param(request, "format").to_lowercase();
    let from_ext = match extension {
        ".mp3" => Container::Mp3,
        ".m4a" => Container::Aac,
        _ => Container::Wav,
    };
    if raw.is_empty() {
        return Some(from_ext);
    }
    let format = match raw.as_str() {
        "wav" => Container::Wav,
        "mp3" => Container::Mp3,
        "aac" => Container::Aac,
        _ => return None,
    };
    (format == from_ext).then_some(format)
}

fn parse_non_negative(value: String) -> Option<u64> {
    if value.is_empty() || value.len() > 10 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

fn ffmpeg_command() -> String {
    if let Some(tools) = std::env::var_os("TURKIFY_TOOLS_DIR") {
        let candidate = PathBuf::from(tools)
            .join("ffmpeg")
            .join(crate::executable_name("ffmpeg"));
        if candidate.is_file() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default();
    let bundled = home.join(".spotdl").join(crate::executable_name("ffmpeg"));
    if bundled.is_file() {
        bundled.to_string_lossy().into_owned()
    } else {
        "ffmpeg".into()
    }
}

fn exclusive_with_retry(dir: &Path, desired: &str) -> io::Result<(String, fs::File)> {
    let mut candidate = unique_target_name(dir, desired);
    for attempt in 0..5 {
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dir.join(&candidate))
        {
            Ok(file) => return Ok((candidate, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                candidate = unique_target_name(dir, &format!("{}-{desired}", now_ms()));
            }
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied && attempt < 4 => {
                std::thread::sleep(std::time::Duration::from_millis(150 * (attempt + 1)));
            }
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "Dosya açılamadı",
    ))
}

async fn stream_body(
    body: hyper::body::Incoming,
    file: &mut fs::File,
    cap: u64,
) -> Result<u64, String> {
    let mut body = body;
    let mut written = 0u64;
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|error| error.to_string())?;
        let Some(data) = frame.data_ref() else {
            continue;
        };
        written += data.len() as u64;
        if written > cap {
            return Err("Parça çok büyük.".into());
        }
        file.write_all(data).map_err(|error| error.to_string())?;
    }
    Ok(written)
}

fn write_error(error: &io::Error, target: &Path) -> String {
    let detail = error.to_string();
    if error.kind() == io::ErrorKind::PermissionDenied {
        return format!("Yazılamadı: dosya başka bir programda açık olabilir ya da antivirüs tarıyordur. Kapatıp tekrar dene. (EPERM {})", target.display()).chars().take(280).collect();
    }
    if error.raw_os_error() == Some(28) || error.raw_os_error() == Some(112) {
        return format!("Yazılamadı: disk dolu. ({})", target.display());
    }
    format!(
        "Yazılamadı: {}",
        detail.chars().take(200).collect::<String>()
    )
}

async fn convert_wav(
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    dir: &Path,
    wav_name: &str,
    stem: &str,
    format: Container,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<String, String> {
    let out_name = unique_target_name(dir, &format!("{stem}{}", format.extension()));
    let wav_target = dir.join(wav_name);
    let out_target = dir.join(&out_name);
    let codec = if format == Container::Aac {
        "aac"
    } else {
        "libmp3lame"
    };
    let args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-i".into(),
        wav_target.to_string_lossy().into_owned(),
        "-codec:a".into(),
        codec.into(),
        "-b:a".into(),
        "192k".into(),
        out_target.to_string_lossy().into_owned(),
    ];
    let result = run_cancellable_command(
        app,
        &shared.coordinator,
        &ffmpeg_command(),
        &args,
        180_000,
        ChildPurpose::Download,
        cancel,
        None,
    )
    .await;
    if result.timed_out || result.code != Some(0) {
        let _ = fs::remove_file(&out_target);
        return Err(if result.timed_out {
            format!(
                "{} dönüştürme zaman aşımına uğradı.",
                format.name().to_uppercase()
            )
        } else {
            format!(
                "{} dönüştürülemedi, FFmpeg kurulu olmayabilir.",
                format.name().to_uppercase()
            )
        });
    }
    if fs::metadata(&out_target)
        .map(|stat| !stat.is_file() || stat.len() < 1024)
        .unwrap_or(true)
    {
        let _ = fs::remove_file(&out_target);
        return Err(format!(
            "{} dosyası oluşturulamadı.",
            format.name().to_uppercase()
        ));
    }
    let _ = fs::remove_file(&wav_target);
    Ok(out_name)
}

struct OutputGuard {
    target: Option<PathBuf>,
}

impl Drop for OutputGuard {
    fn drop(&mut self) {
        if let Some(target) = &self.target {
            let _ = fs::remove_file(target);
        }
    }
}

pub async fn handle_remix_save_request(
    request: Request<hyper::body::Incoming>,
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    state: &Arc<RemixState>,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    if request.uri().path() != "/api/remix/save" {
        return None;
    }
    if let Some(rejection) = host_only_rejection(&request) {
        return Some(rejection);
    }
    if request.method() == hyper::Method::DELETE {
        let id = param(&request, "uploadId");
        if !regex::Regex::new(r"^[A-Za-z0-9-]{8,80}$")
            .unwrap()
            .is_match(&id)
        {
            return Some(error(StatusCode::BAD_REQUEST, "Geçersiz yükleme kimliği."));
        }
        sweep(state);
        if let Some(entry) = state.uploads.lock().unwrap().remove(&id) {
            let _ = fs::remove_file(entry.dir.join(entry.name));
        }
        return Some(response(StatusCode::OK, json!({"aborted":true})));
    }
    if request.method() != hyper::Method::POST {
        return None;
    }
    let raw_name = param(&request, "name");
    if raw_name.is_empty() {
        return Some(error(StatusCode::BAD_REQUEST, "Dosya adı gerekli."));
    }
    let extension = Path::new(&raw_name)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if !matches!(extension.as_str(), ".wav" | ".mp3" | ".m4a") {
        return Some(error(
            StatusCode::BAD_REQUEST,
            "Yalnızca .wav/.mp3/.m4a yazılabilir.",
        ));
    }
    let Some(format) = parse_container(&request, &extension) else {
        return Some(error(
            StatusCode::BAD_REQUEST,
            "Biçim uyuşmuyor (format/name).",
        ));
    };
    let stem = sanitize_download_file_name(&raw_name[..raw_name.len() - 4], 80);
    let desired = format!("{stem}.wav");
    let (dir, _) = read_download_dir(&crate::playback_api::data_dir(root));
    if let Some(problem) = check_download_dir(&dir) {
        return Some(error(
            StatusCode::BAD_REQUEST,
            &format!("{problem} ({dir})"),
        ));
    }
    let dir = PathBuf::from(dir);
    sweep(state);
    let upload_id = param(&request, "uploadId");
    if upload_id.is_empty() {
        return Some(
            save_single(
                request.into_body(),
                app,
                shared,
                &dir,
                &desired,
                &stem,
                format,
            )
            .await,
        );
    }
    let index = parse_non_negative(param(&request, "index"));
    let count = parse_non_negative(param(&request, "count"));
    let total = parse_non_negative(param(&request, "total"));
    Some(
        save_chunk(
            request.into_body(),
            app,
            shared,
            state,
            &dir,
            &desired,
            &stem,
            format,
            &upload_id,
            index,
            count,
            total,
        )
        .await,
    )
}

fn sweep(state: &Arc<RemixState>) {
    let stale = state
        .uploads
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, entry)| now_ms().saturating_sub(entry.updated_at) > TTL)
        .map(|(id, entry)| (id.clone(), entry.dir.join(&entry.name)))
        .collect::<Vec<_>>();
    for (id, target) in stale {
        state.uploads.lock().unwrap().remove(&id);
        let _ = fs::remove_file(target);
    }
}

async fn save_single(
    body: hyper::body::Incoming,
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    dir: &Path,
    desired: &str,
    stem: &str,
    format: Container,
) -> Response<ResponseBody> {
    let (name, mut file) = match exclusive_with_retry(dir, desired) {
        Ok(opened) => opened,
        Err(io_error) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &write_error(&io_error, &dir.join(desired)),
            )
        }
    };
    let target = dir.join(&name);
    let mut guard = OutputGuard {
        target: Some(target.clone()),
    };
    let written = match stream_body(body, &mut file, MAX_BYTES).await {
        Ok(written) => written,
        Err(message) if message == "Parça çok büyük." => {
            return error(StatusCode::PAYLOAD_TOO_LARGE, &message)
        }
        Err(message) => return error(StatusCode::INTERNAL_SERVER_ERROR, &message),
    };
    if written < 1024 {
        return error(StatusCode::BAD_REQUEST, "Dosya çok küçük.");
    }
    if format == Container::Wav {
        guard.target = None;
        return response(
            StatusCode::OK,
            json!({"saved":true,"name":name,"dir":dir,"bytes":written}),
        );
    }
    match convert_wav(app, shared, dir, &name, stem, format, None).await {
        Ok(out_name) => {
            guard.target = None;
            let bytes = fs::metadata(dir.join(&out_name))
                .map(|stat| stat.len())
                .unwrap_or(0);
            response(
                StatusCode::OK,
                json!({"saved":true,"name":out_name,"dir":dir,"bytes":bytes}),
            )
        }
        Err(message) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &message.chars().take(280).collect::<String>(),
        ),
    }
}

async fn save_chunk(
    body: hyper::body::Incoming,
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    state: &Arc<RemixState>,
    dir: &Path,
    desired: &str,
    stem: &str,
    format: Container,
    upload_id: &str,
    index: Option<u64>,
    count: Option<u64>,
    total: Option<u64>,
) -> Response<ResponseBody> {
    if !regex::Regex::new(r"^[A-Za-z0-9-]{8,80}$")
        .unwrap()
        .is_match(upload_id)
    {
        return error(StatusCode::BAD_REQUEST, "Geçersiz yükleme kimliği.");
    }
    let (Some(index), Some(count), Some(total)) = (index, count, total) else {
        return error(
            StatusCode::BAD_REQUEST,
            "Parça bilgisi eksik (index/count/total).",
        );
    };
    if count < 1 || count > 4096 || index >= count {
        return error(StatusCode::BAD_REQUEST, "Parça numarası geçersiz.");
    }
    if !(1024..=MAX_BYTES).contains(&total) {
        return error(StatusCode::BAD_REQUEST, "Dosya boyutu geçersiz.");
    }
    if index == 0 {
        let (name, mut file) = match exclusive_with_retry(dir, desired) {
            Ok(opened) => opened,
            Err(io_error) => {
                return error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &write_error(&io_error, &dir.join(desired)),
                )
            }
        };
        let target = dir.join(&name);
        let mut guard = OutputGuard {
            target: Some(target.clone()),
        };
        let bytes = match stream_body(body, &mut file, CHUNK_MAX).await {
            Ok(bytes) => bytes,
            Err(message) if message == "Parça çok büyük." => {
                return error(StatusCode::PAYLOAD_TOO_LARGE, &message)
            }
            Err(message) => return error(StatusCode::INTERNAL_SERVER_ERROR, &message),
        };
        if bytes == 0 {
            return error(StatusCode::BAD_REQUEST, "Parça boş geldi.");
        }
        if count == 1 {
            guard.target = None;
            return finish_multipart(
                app, shared, state, dir, &name, stem, format, &target, total, upload_id,
            )
            .await;
        }
        state.uploads.lock().unwrap().insert(
            upload_id.into(),
            MultipartUpload {
                name: name.clone(),
                dir: dir.to_path_buf(),
                stem: stem.into(),
                total,
                count,
                format,
                updated_at: now_ms(),
            },
        );
        guard.target = None;
        return response(
            StatusCode::OK,
            json!({"saved":false,"name":name,"dir":dir,"bytes":bytes,"index":index}),
        );
    }
    let entry = state.uploads.lock().unwrap().get(upload_id).cloned();
    let Some(entry) = entry.filter(|entry| {
        entry.dir == dir
            && entry.stem == stem
            && entry.count == count
            && entry.total == total
            && entry.format == format
    }) else {
        return error(StatusCode::NOT_FOUND, "Yükleme bulunamadı, baştan başla.");
    };
    let target = dir.join(&entry.name);
    if !target.is_file() {
        state.uploads.lock().unwrap().remove(upload_id);
        return error(StatusCode::NOT_FOUND, "Yükleme bulunamadı, baştan başla.");
    }
    let mut guard = OutputGuard {
        target: Some(target.clone()),
    };
    let mut file = match fs::OpenOptions::new().append(true).open(&target) {
        Ok(file) => file,
        Err(io_error) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &write_error(&io_error, &target),
            )
        }
    };
    let bytes = match stream_body(body, &mut file, CHUNK_MAX).await {
        Ok(bytes) => bytes,
        Err(message) if message == "Parça çok büyük." => {
            return error(StatusCode::PAYLOAD_TOO_LARGE, &message)
        }
        Err(message) => return error(StatusCode::INTERNAL_SERVER_ERROR, &message),
    };
    if bytes == 0 {
        return error(StatusCode::BAD_REQUEST, "Parça boş geldi.");
    }
    if index < count - 1 {
        let size = fs::metadata(&target).map(|stat| stat.len()).unwrap_or(0);
        if size > MAX_BYTES {
            return error(StatusCode::PAYLOAD_TOO_LARGE, "Dosya çok büyük.");
        }
        if let Some(current) = state.uploads.lock().unwrap().get_mut(upload_id) {
            current.updated_at = now_ms();
        }
        guard.target = None;
        return response(
            StatusCode::OK,
            json!({"saved":false,"name":entry.name,"dir":dir,"bytes":size,"index":index}),
        );
    }
    guard.target = None;
    finish_multipart(
        app,
        shared,
        state,
        dir,
        &entry.name,
        stem,
        format,
        &target,
        total,
        upload_id,
    )
    .await
}

async fn finish_multipart(
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    state: &Arc<RemixState>,
    dir: &Path,
    wav_name: &str,
    stem: &str,
    format: Container,
    target: &Path,
    total: u64,
    upload_id: &str,
) -> Response<ResponseBody> {
    state.uploads.lock().unwrap().remove(upload_id);
    let size = fs::metadata(target)
        .map(|stat| stat.len() as i64)
        .unwrap_or(-1);
    if size != total as i64 {
        let _ = fs::remove_file(target);
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("Dosya eksik yazıldı ({size}/{total} bayt), tekrar dene."),
        );
    }
    if size < 1024 {
        let _ = fs::remove_file(target);
        return error(StatusCode::BAD_REQUEST, "Dosya çok küçük.");
    }
    if format == Container::Wav {
        return response(
            StatusCode::OK,
            json!({"saved":true,"name":wav_name,"dir":dir,"bytes":size}),
        );
    }
    let mut guard = OutputGuard {
        target: Some(target.to_path_buf()),
    };
    match convert_wav(app, shared, dir, wav_name, stem, format, None).await {
        Ok(out_name) => {
            guard.target = None;
            let bytes = fs::metadata(dir.join(&out_name))
                .map(|stat| stat.len())
                .unwrap_or(0);
            response(
                StatusCode::OK,
                json!({"saved":true,"name":out_name,"dir":dir,"bytes":bytes}),
            )
        }
        Err(message) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &message.chars().take(280).collect::<String>(),
        ),
    }
}
