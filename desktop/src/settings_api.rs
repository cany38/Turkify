use std::collections::HashSet;
use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

use bytes::Bytes;
use http::header::{HeaderValue, CACHE_CONTROL, CONTENT_TYPE, LOCATION, SET_COOKIE};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use time::OffsetDateTime;

use crate::download_api::DownloadShared;
use crate::file_lock::{acquire_file_lock, LockOwner};
use crate::media::ResponseBody;

const MAX_HANDOFF_BYTES: usize = 16 * 1024 * 1024;
const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;
use crate::transfer_archive::MAX_HISTORY_ENTRIES;

pub struct SettingsState {
    started_at_ms: u64,
    pub staged: Mutex<Option<Value>>,
}

impl SettingsState {
    pub fn new(started_at_ms: u64) -> Self {
        Self {
            started_at_ms,
            staged: Mutex::new(None),
        }
    }
}

fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn body(full: Full<Bytes>) -> ResponseBody {
    full.map_err(|never| match never {}).boxed_unsync()
}

pub fn json_response(status: StatusCode, value: Value, no_store: bool) -> Response<ResponseBody> {
    let mut response = Response::new(body(Full::new(Bytes::from(
        serde_json::to_vec(&value).unwrap(),
    ))));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if no_store {
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

fn text_response(status: StatusCode, text: &'static str) -> Response<ResponseBody> {
    let mut response = Response::new(body(Full::new(Bytes::from_static(text.as_bytes()))));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain;charset=UTF-8"),
    );
    response
}

pub(crate) fn cookie(request: &Request<Incoming>, name: &str) -> Option<String> {
    let header = request.headers().get(http::header::COOKIE)?.to_str().ok()?;
    for pair in header.split(';') {
        let entry = pair.trim();
        let Some((key, value)) = entry.split_once('=') else {
            continue;
        };
        if key.trim() == name && !value.trim().is_empty() {
            return Some(value.trim().to_string());
        }
    }
    None
}

fn lan_mode() -> bool {
    env::var_os("TURKIFY_LAN_TOKEN")
        .map(|value| !value.is_empty())
        .unwrap_or(false)
}

fn is_host_request(request: &Request<Incoming>) -> bool {
    if !lan_mode() {
        return true;
    }
    let Some(expected) = env::var("TURKIFY_HOST_TOKEN")
        .ok()
        .filter(|value| !value.is_empty())
    else {
        return false;
    };
    cookie(request, "turkify_host").as_deref() == Some(expected.as_str())
}

pub(crate) fn host_rejection(request: &Request<Incoming>) -> Option<Response<ResponseBody>> {
    (!is_host_request(request)).then(|| json_response(
        StatusCode::FORBIDDEN,
        json!({"error":"Bu islem yalnizca bu bilgisayardan yapilabilir.","code":"HOST_ONLY","accessMode":"lan"}),
        false,
    ))
}

pub(crate) fn tokens_match(given: &str, expected: &str) -> bool {
    let left = given.as_bytes();
    let right = expected.as_bytes();
    let length = left.len().max(right.len());
    let mut difference = 0u8;
    for index in 0..length {
        difference |=
            left.get(index).copied().unwrap_or(0) ^ right.get(index).copied().unwrap_or(0);
    }
    left.len() == right.len() && difference == 0
}

fn query_value(request: &Request<Incoming>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

async fn parse_json(
    request: Request<Incoming>,
    limit: usize,
) -> Result<Value, Response<ResponseBody>> {
    let collected = Limited::new(request.into_body(), limit)
        .collect()
        .await
        .map_err(|_| {
            json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({"error":"Istek govdesi cok buyuk."}),
                false,
            )
        })?;
    serde_json::from_slice(&collected.to_bytes()).map_err(|_| {
        json_response(
            StatusCode::BAD_REQUEST,
            json!({"error":"Gecersiz istek govdesi."}),
            false,
        )
    })
}

fn temporary_path(target: &Path) -> PathBuf {
    PathBuf::from(format!(
        "{}.tmp-{}-{}",
        target.display(),
        std::process::id(),
        uuid::Uuid::new_v4()
    ))
}

pub(crate) fn atomic_write(target: &Path, contents: &[u8]) -> io::Result<()> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let temporary = temporary_path(target);
    let result = fs::write(&temporary, contents).and_then(|_| fs::rename(&temporary, target));
    let _ = fs::remove_file(&temporary);
    result
}

fn iso_time(timestamp_ms: u64) -> String {
    let datetime = OffsetDateTime::from_unix_timestamp_nanos(timestamp_ms as i128 * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH);
    datetime
        .format(time::macros::format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
        ))
        .unwrap_or_else(|_| "1970-01-01T00:00:00.000Z".to_string())
}

fn server_status(request: &Request<Incoming>, started_at_ms: u64) -> Response<ResponseBody> {
    let local = is_host_request(request);
    let now = millis();
    json_response(
        StatusCode::OK,
        json!({
            "running":true,
            "url":"http://localhost:3402",
            "uptimeSeconds":now.saturating_sub(started_at_ms) / 1000,
            "startedAt":iso_time(started_at_ms),
            "version":env::var("npm_package_version").unwrap_or_else(|_| "0.1.0".to_string()),
            "accessMode":if local { "local" } else { "lan" },
            "downloadsEnabled":local,
            "instance":env::var("TURKIFY_INSTANCE").ok()
        }),
        true,
    )
}

fn pair_cookie(name: &str, token: &str) -> String {
    let expires = OffsetDateTime::from_unix_timestamp((millis() / 1000) as i64)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH)
        + time::Duration::days(365);
    let expires = expires
        .format(time::macros::format_description!(
            "[weekday], [day] [month] [year] [hour]:[minute]:[second] GMT"
        ))
        .unwrap_or_else(|_| "Thu, 01 Jan 1970 00:00:00 GMT".to_string());
    format!("{name}={token}; Path=/; Expires={expires}; Max-Age=31536000; HttpOnly; SameSite=lax")
}

fn pair(request: &Request<Incoming>) -> Response<ResponseBody> {
    let Ok(expected) = env::var("TURKIFY_LAN_TOKEN") else {
        return text_response(StatusCode::FORBIDDEN, "LAN pairing required");
    };
    if expected.is_empty()
        || query_value(request, "token")
            .as_deref()
            .map(|given| tokens_match(given, &expected))
            != Some(true)
    {
        return text_response(StatusCode::FORBIDDEN, "LAN pairing required");
    }
    let mut response = Response::new(body(Full::new(Bytes::new())));
    *response.status_mut() = StatusCode::TEMPORARY_REDIRECT;
    response
        .headers_mut()
        .insert(LOCATION, HeaderValue::from_static("/"));
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    let lan_cookie = pair_cookie("turkify_lan", &expected);
    response
        .headers_mut()
        .append(SET_COOKIE, HeaderValue::from_str(&lan_cookie).unwrap());
    if let Ok(host) = env::var("TURKIFY_HOST_TOKEN") {
        if !host.is_empty()
            && query_value(request, "host")
                .as_deref()
                .map(|given| tokens_match(given, &host))
                == Some(true)
        {
            let host_cookie = pair_cookie("turkify_host", &host);
            response
                .headers_mut()
                .append(SET_COOKIE, HeaderValue::from_str(&host_cookie).unwrap());
        }
    }
    response
}

fn parse_handoff_entries(value: &Value) -> Option<Map<String, Value>> {
    let source = value.as_object()?;
    if source.len() > 1000 {
        return None;
    }
    let mut entries = Map::new();
    for (key, value) in source {
        if !key.starts_with("turkify") || key.encode_utf16().count() > 200 || !value.is_string() {
            return None;
        }
        entries.insert(key.clone(), value.clone());
    }
    Some(entries)
}

fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim().trim_matches(['[', ']']).to_ascii_lowercase();
    bare == "localhost"
        || bare == "::1"
        || bare == "0:0:0:0:0:0:0:1"
        || bare.ends_with(".localhost")
        || bare
            .parse::<std::net::Ipv4Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

fn origin_host_port(url: &url::Url) -> Option<(String, u16)> {
    let host = url.host_str()?.to_ascii_lowercase();
    let port = url.port_or_known_default()?;
    Some((host, port))
}

fn handoff_origin_allowed(origin: &str, host_header: &str) -> bool {
    let Ok(origin_url) = url::Url::parse(origin) else {
        return false;
    };
    if !matches!(origin_url.scheme(), "http" | "https") {
        return false;
    }
    let host_header = host_header.split(',').next().unwrap_or_default().trim();
    if host_header.is_empty() {
        return false;
    }
    let Ok(host_url) = url::Url::parse(&format!("{}://{}", origin_url.scheme(), host_header)) else {
        return false;
    };
    let (Some((origin_host, origin_port)), Some((request_host, request_port))) =
        (origin_host_port(&origin_url), origin_host_port(&host_url))
    else {
        return false;
    };
    if origin_port != request_port {
        return false;
    }
    origin_host == request_host
        || (is_loopback_host(&origin_host) && is_loopback_host(&request_host))
}

async fn handoff(request: Request<Incoming>, root: &Path) -> Response<ResponseBody> {
    if let Some(rejected) = host_rejection(&request) {
        return rejected;
    }
    if let Some(origin) = request
        .headers()
        .get(http::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    {
        let host = request
            .headers()
            .get(http::header::HOST)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        if !handoff_origin_allowed(origin, host) {
            return json_response(
                StatusCode::FORBIDDEN,
                json!({"error":"Bu kaynaga izin verilmiyor."}),
                false,
            );
        }
    }
    let body = match parse_json(request, MAX_HANDOFF_BYTES).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Some(entries) = body.get("entries").and_then(parse_handoff_entries) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error":"Gecersiz aktarim kayitlari."}),
            false,
        );
    };
    let target = root.join(".runtime").join("app-handoff.json");
    let contents = match serde_json::to_vec(&json!({"savedAt":millis(),"entries":entries})) {
        Ok(contents) => contents,
        Err(_) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error":"Aktarim kaydedilemedi."}),
                false,
            )
        }
    };
    if atomic_write(&target, &contents).is_err() {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":"Aktarim kaydedilemedi."}),
            false,
        );
    }
    json_response(StatusCode::OK, json!({"saved":true}), true)
}

fn home_dir() -> PathBuf {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn normalize_download_dir(value: &Value) -> Option<String> {
    let mut text = value.as_str()?.trim().to_string();
    if text.len() >= 2 && text.starts_with('"') && text.ends_with('"') {
        text = text[1..text.len() - 1].trim().to_string();
    }
    if text.is_empty() || text.contains('\0') || text.starts_with("\\\\") || text.starts_with("//")
    {
        return None;
    }
    let bytes = text.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || !matches!(bytes[2], b'\\' | b'/')
    {
        return None;
    }
    let mut normalized = PathBuf::new();
    for component in Path::new(&text).components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Some(normalized.to_string_lossy().to_string())
}

pub(crate) fn read_download_dir(root: &Path) -> (String, bool) {
    let root = crate::playback_api::data_dir(root);
    let fallback = || {
        (
            home_dir().join("Downloads").to_string_lossy().to_string(),
            false,
        )
    };
    let Ok(raw) = fs::read_to_string(root.join(".turkify-download-dir.json")) else {
        return fallback();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return fallback();
    };
    match parsed.get("dir").and_then(normalize_download_dir) {
        Some(dir) => (dir, true),
        None => fallback(),
    }
}

pub(crate) fn check_download_dir(dir: &str) -> Option<String> {
    let path = Path::new(dir);
    match fs::metadata(path) {
        Ok(metadata) if !metadata.is_dir() => return Some("Bu yol bir klasör değil.".to_string()),
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return fs::create_dir_all(path)
                .err()
                .map(|_| "Klasör bulunamadı.".to_string());
        }
        Err(error) if matches!(error.kind(), io::ErrorKind::PermissionDenied) => {
            return Some("Bu klasöre yazma izni yok.".to_string());
        }
        Err(_) => return Some("Klasöre erişilemedi.".to_string()),
    }
    let probe = path.join(format!(
        ".turkify-write-test-{}-{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            None
        }
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            Some("Bu klasöre yazma izni yok.".to_string())
        }
        Err(_) => Some("Klasöre erişilemedi.".to_string()),
    }
}

async fn download_dir(request: Request<Incoming>, root: &Path) -> Response<ResponseBody> {
    if let Some(rejected) = host_rejection(&request) {
        return rejected;
    }
    if request.method() == Method::GET {
        let (dir, custom) = read_download_dir(root);
        let problem = check_download_dir(&dir);
        return json_response(
            StatusCode::OK,
            json!({"dir":dir,"custom":custom,"problem":problem}),
            false,
        );
    }
    let body = match parse_json(request, MAX_JSON_BYTES).await {
        Ok(body) => body,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Geçersiz istek."}),
                false,
            )
        }
    };
    let Some(dir) = body.get("dir").and_then(normalize_download_dir) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error":"Tam bir klasör yolu gerekli (örn. D:\\Music\\Downloads)."}),
            false,
        );
    };
    if let Some(problem) = check_download_dir(&dir) {
        return json_response(StatusCode::BAD_REQUEST, json!({"error":problem}), false);
    }
    let target = root.join(".turkify-download-dir.json");
    let contents = serde_json::to_vec_pretty(&json!({"dir":dir})).unwrap();
    if let Err(error) = atomic_write(&target, &contents) {
        let message = error.to_string().chars().take(200).collect::<String>();
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":format!("Seçim kaydedilemedi: {message}")}),
            false,
        );
    }
    json_response(
        StatusCode::OK,
        json!({"dir":dir,"custom":true,"problem":null}),
        false,
    )
}

fn valid_token(value: &str) -> bool {
    let text = value.trim();
    (16..=256).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub(crate) fn normalize_device_url(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return None;
    }
    if let Some((scheme, rest)) = trimmed.split_once(':') {
        let looks_like_port = rest
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_digit());
        if !looks_like_port
            && !scheme.eq_ignore_ascii_case("http")
            && !scheme.eq_ignore_ascii_case("https")
        {
            return None;
        }
    }
    let with_scheme = if trimmed.to_ascii_lowercase().starts_with("http://")
        || trimmed.to_ascii_lowercase().starts_with("https://")
    {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = url::Url::parse(&with_scheme).ok()?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host.starts_with("169.254.")
        || matches!(host.as_str(), "0.0.0.0" | "::" | "[::]")
        || host.starts_with("fe80:")
        || host.starts_with("[fe80:")
    {
        return None;
    }
    Some(parsed.origin().ascii_serialization())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Device {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) token: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct DeviceFile {
    pub(crate) devices: Vec<Device>,
    #[serde(rename = "mainUrl")]
    pub(crate) main_url: String,
}

fn empty_devices() -> DeviceFile {
    DeviceFile {
        devices: Vec::new(),
        main_url: String::new(),
    }
}

fn sanitize_devices(value: Option<&Value>) -> Vec<Device> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut seen_ids = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let Some(record) = item.as_object() else {
            continue;
        };
        let Some(url) = record
            .get("url")
            .and_then(Value::as_str)
            .and_then(normalize_device_url)
        else {
            continue;
        };
        if !seen.insert(url.clone()) {
            continue;
        }
        let fallback_id = url
            .chars()
            .map(|character| {
                if character.is_ascii_alphanumeric() {
                    character
                } else {
                    '-'
                }
            })
            .take(64)
            .collect::<String>();
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| {
                (1..=64).contains(&id.len())
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            })
            .unwrap_or(&fallback_id)
            .to_string();
        // The fallback id is lossy, so two different origins can produce the
        // same 64 characters. Keep ids unique; otherwise one delete would
        // remove both devices and a token could follow the wrong one.
        let base_id = id;
        let mut id = base_id.clone();
        let mut suffix = 2usize;
        while !seen_ids.insert(id.clone()) {
            let tail = format!("-{suffix}");
            let keep = 64usize.saturating_sub(tail.len()).max(1);
            let prefix = base_id.chars().take(keep).collect::<String>();
            id = format!("{prefix}{tail}");
            suffix += 1;
        }
        let fallback_name = url
            .trim_start_matches("http://")
            .trim_start_matches("https://")
            .to_string();
        let name = record
            .get("name")
            .and_then(Value::as_str)
            .map(|name| {
                let cleaned = name.split_whitespace().collect::<Vec<_>>().join(" ");
                let truncated = cleaned.chars().take(40).collect::<String>();
                if truncated.is_empty() {
                    fallback_name.clone()
                } else {
                    truncated
                }
            })
            .unwrap_or(fallback_name);
        let token = record
            .get("token")
            .and_then(Value::as_str)
            .filter(|token| valid_token(token))
            .map(|token| token.trim().to_string());
        out.push(Device {
            id,
            name,
            url,
            token,
        });
        if out.len() >= 12 {
            break;
        }
    }
    out
}

fn validate_device_file(value: &Value) -> Option<DeviceFile> {
    let record = value.as_object()?;
    if !record.get("devices").is_some_and(Value::is_array) {
        return None;
    }
    let devices = sanitize_devices(record.get("devices"));
    let main_url = record
        .get("mainUrl")
        .and_then(Value::as_str)
        .and_then(normalize_device_url)
        .unwrap_or_default();
    let main_url = if devices.iter().any(|device| device.url == main_url) {
        main_url
    } else {
        String::new()
    };
    Some(DeviceFile { devices, main_url })
}

pub(crate) fn read_devices(root: &Path) -> io::Result<DeviceFile> {
    let root = crate::playback_api::data_dir(root);
    let target = root.join(".turkify-devices.json");
    let bytes = match fs::read(&target) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(empty_devices()),
        Err(error) => return Err(error),
    };
    let raw = String::from_utf8_lossy(&bytes);
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return recover_devices(&root);
    }
    match serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|value| validate_device_file(&value))
    {
        Some(file) => Ok(file),
        None => recover_devices(&root),
    }
}

fn recover_devices(root: &Path) -> io::Result<DeviceFile> {
    let backup = root.join(".turkify-devices.json.bak");
    if let Ok(bytes) = fs::read(&backup) {
        let raw = String::from_utf8_lossy(&bytes);
        let trimmed = raw.trim_start_matches('\u{feff}').trim();
        if !trimmed.is_empty() {
            if let Some(file) = serde_json::from_str::<Value>(trimmed)
                .ok()
                .and_then(|value| validate_device_file(&value))
            {
                // Do not write the recovered backup over the target from a
                // read path: a concurrent successful write would be clobbered
                // and a plain write is not atomic. The next write_devices()
                // repairs the file under the lock.
                return Ok(file);
            }
        }
    }
    Ok(empty_devices())
}

fn write_devices(root: &Path, input: &Value) -> io::Result<DeviceFile> {
    let target = root.join(".turkify-devices.json");
    let _guard = acquire_file_lock(&target, LockOwner::Rust, Duration::from_secs(5))?;
    let Some(devices_value) = input.get("devices") else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "devices array required",
        ));
    };
    if !devices_value.is_array() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "devices array required",
        ));
    }
    let stored = read_devices(root)?;
    let mut devices = sanitize_devices(input.get("devices"));
    for device in &mut devices {
        if device.token.is_some() {
            continue;
        }
        device.token = stored
            .devices
            .iter()
            .find(|old| old.url == device.url)
            .and_then(|old| old.token.clone());
    }
    let main_url = input
        .get("mainUrl")
        .and_then(Value::as_str)
        .and_then(normalize_device_url)
        .unwrap_or_default();
    let main_url = if devices.iter().any(|device| device.url == main_url) {
        main_url
    } else {
        String::new()
    };
    let payload = DeviceFile { devices, main_url };
    let backup = root.join(".turkify-devices.json.bak");
    if let Ok(existing) = fs::read_to_string(&target) {
        if serde_json::from_str::<Value>(existing.trim_start_matches('\u{feff}'))
            .ok()
            .and_then(|value| validate_device_file(&value))
            .is_some()
        {
            let temporary = temporary_path(&backup);
            if fs::write(&temporary, &existing).is_ok() {
                let _ = fs::rename(&temporary, &backup);
            }
            let _ = fs::remove_file(&temporary);
        }
    }
    atomic_write(&target, &serde_json::to_vec(&payload).unwrap())?;
    if !backup.exists() {
        let _ = fs::write(&backup, serde_json::to_vec(&payload).unwrap());
    }
    Ok(payload)
}

fn same_origin(device_url: &str, page_origin: &str) -> bool {
    let (Ok(left), Ok(right)) = (url::Url::parse(device_url), url::Url::parse(page_origin)) else {
        return false;
    };
    left.host_str().map(str::to_ascii_lowercase) == right.host_str().map(str::to_ascii_lowercase)
        && left.port_or_known_default() == right.port_or_known_default()
}

fn this_machine(device_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(device_url) else {
        return false;
    };
    if parsed.port_or_known_default() != Some(3402) {
        return false;
    }
    let host = parsed
        .host_str()
        .unwrap_or_default()
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    if host == "localhost" || host == "::1" || host.ends_with(".localhost") {
        return true;
    }
    if host
        .parse::<std::net::Ipv4Addr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
    {
        return true;
    }
    if_addrs::get_if_addrs().ok().is_some_and(|interfaces| {
        interfaces
            .iter()
            .any(|interface| interface.addr.ip().to_string() == host)
    })
}

async fn probe_device(url: &str) -> &'static str {
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_millis(2500))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return "offline";
    };
    match client
        .get(format!("{url}/api/server"))
        .header("x-turkify-client", "1")
        .send()
        .await
    {
        Ok(_) => "online",
        Err(_) => "offline",
    }
}

fn page_origin(request: &Request<Incoming>) -> String {
    request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(|host| format!("http://{host}"))
        .unwrap_or_default()
}

async fn devices_with_status(origin: String, root: &Path) -> io::Result<(Vec<Value>, String)> {
    let file = read_devices(root)?;
    let probes = file.devices.iter().map(|device| {
        let current =
            (!origin.is_empty() && same_origin(&device.url, &origin)) || this_machine(&device.url);
        let url = device.url.clone();
        async move {
            if current {
                "self"
            } else {
                probe_device(&url).await
            }
        }
    });
    let statuses = futures_util::future::join_all(probes).await;
    let devices = file
        .devices
        .iter()
        .zip(statuses)
        .map(|(device, status)| {
            let current = status == "self";
            json!({
                "id":device.id,"name":device.name,"url":device.url,
                "hasToken":device.token.is_some(),"current":current,
                "main":device.url == file.main_url,"status":status
            })
        })
        .collect();
    Ok((devices, origin))
}

async fn devices(request: Request<Incoming>, root: &Path) -> Response<ResponseBody> {
    let origin = page_origin(&request);
    if request.method() == Method::PUT {
        if let Some(rejected) = host_rejection(&request) {
            return rejected;
        }
        let body = match parse_json(request, MAX_JSON_BYTES).await {
            Ok(body) => body,
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({"error":"Gecersiz istek govdesi."}),
                    false,
                )
            }
        };
        if let Err(error) = write_devices(root, &body) {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error":error.to_string()}),
                false,
            );
        }
    }
    match devices_with_status(origin, root).await {
        Ok((devices, origin)) => json_response(
            StatusCode::OK,
            json!({"devices":devices,"origin":origin}),
            true,
        ),
        Err(error) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":error.to_string()}),
            false,
        ),
    }
}

fn number(record: &Map<String, Value>, key: &str) -> Option<f64> {
    record
        .get(key)
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
}

pub(crate) fn js_number(value: f64) -> Value {
    if value.fract() == 0.0 && value >= i64::MIN as f64 && value <= i64::MAX as f64 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn clean_remix(value: &Value, require_range: bool) -> Option<Value> {
    let record = value.as_object()?;
    let (speed, reverb, bass) = (
        number(record, "speed")?,
        number(record, "reverb")?,
        number(record, "bass")?,
    );
    if require_range
        && (!(0.5..=2.0).contains(&speed)
            || !(0.0..=1.0).contains(&reverb)
            || !(0.0..=1.0).contains(&bass))
    {
        return None;
    }
    let speed = speed.clamp(0.5, 2.0);
    let reverb = reverb.clamp(0.0, 1.0);
    let bass = bass.clamp(0.0, 1.0);
    if speed == 1.0 && reverb == 0.0 && bass == 0.0 {
        return None;
    }
    Some(json!({"speed":js_number(speed),"reverb":js_number(reverb),"bass":js_number(bass)}))
}

fn wrapped_text(
    record: &Map<String, Value>,
    key: &str,
    max_length: usize,
    truncate: bool,
) -> Option<String> {
    let value = record.get(key)?.as_str()?;
    let value = if truncate { value.trim() } else { value };
    if value.is_empty() || (!truncate && value.chars().count() > max_length) {
        return None;
    }
    Some(value.chars().take(max_length).collect())
}

fn wrapped_buckets(value: Option<&Value>, length: usize) -> Value {
    let source = value.and_then(Value::as_array);
    Value::Array(
        (0..length)
            .map(|index| {
                let value = source
                    .and_then(|values| values.get(index))
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite() && *value >= 0.0)
                    .unwrap_or(0.0)
                    .round();
                js_number(value)
            })
            .collect(),
    )
}

fn clean_wrapped_meta(value: &Value, now: f64) -> Option<Value> {
    const TTL_MS: f64 = 90.0 * 24.0 * 60.0 * 60.0 * 1_000.0;
    let entries = value.as_object()?.get("entries")?.as_object()?;
    let mut cleaned = Vec::new();
    for (key, value) in entries {
        if key.is_empty() || key.chars().count() > 512 {
            continue;
        }
        let Some(record) = value.as_object() else {
            continue;
        };
        let Some(fetched_at) = number(record, "fetchedAt").filter(|value| *value >= 0.0) else {
            continue;
        };
        if fetched_at > now + 5.0 * 60.0 * 1_000.0 || now - fetched_at >= TTL_MS {
            continue;
        }
        let raw_meta = record.get("meta")?;
        let meta = if raw_meta.is_null() {
            Value::Null
        } else {
            let Some(meta) = raw_meta.as_object() else {
                continue;
            };
            let mut clean = Map::new();
            for (key, max_length) in [("genre", 80), ("album", 240), ("cover", 2_048)] {
                if let Some(value) = wrapped_text(meta, key, max_length, true) {
                    clean.insert(key.to_string(), json!(value));
                }
            }
            if let Some(year) = number(meta, "releaseYear").filter(|year| {
                year.fract() == 0.0 && *year >= 1900.0 && *year <= 2100.0
            }) {
                clean.insert("releaseYear".to_string(), js_number(year));
            }
            if clean.is_empty() {
                continue;
            }
            Value::Object(clean)
        };
        cleaned.push((key.clone(), fetched_at, meta));
    }
    cleaned.sort_by(|left, right| right.1.total_cmp(&left.1));
    let mut out = Map::new();
    for (key, fetched_at, meta) in cleaned.into_iter().take(500) {
        out.insert(key, json!({"meta":meta,"fetchedAt":js_number(fetched_at)}));
    }
    if out.is_empty() {
        None
    } else {
        Some(json!({"version":1,"entries":Value::Object(out)}))
    }
}

/// Wrapped snapshots use the same validation and entry caps as the browser packet cleaner.
pub(crate) fn clean_wrapped_fields(source: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(years) = source.get("wrappedYearly").and_then(Value::as_object) {
        let mut years = years
            .iter()
            .filter(|(year, value)| {
                year.len() == 4
                    && year.bytes().all(|byte| byte.is_ascii_digit())
                    && value.is_object()
            })
            .map(|(year, value)| (year.clone(), value.clone()))
            .collect::<Vec<_>>();
        years.sort_by(|left, right| right.0.cmp(&left.0));
        let mut cleaned_years = Map::new();
        for (year, value) in years.into_iter().take(10) {
            let Some(record) = value.as_object() else {
                continue;
            };
            let mut tracks = record
                .get("tracks")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .filter_map(|(id, value)| {
                    if id.is_empty() || id.chars().count() > 512 || id.starts_with("blob:") {
                        return None;
                    }
                    let track = value.as_object()?;
                    let plays = number(track, "plays").unwrap_or(0.0).max(0.0);
                    let seconds = number(track, "seconds").unwrap_or(0.0).max(0.0);
                    let last_played = number(track, "lastPlayed").unwrap_or(0.0).max(0.0);
                    if plays <= 0.0 && seconds <= 0.0 {
                        return None;
                    }
                    let mut clean = Map::new();
                    for (key, max_length) in [
                        ("title", 500),
                        ("artist", 500),
                        ("album", 500),
                        ("cover", 2_048),
                    ] {
                        if let Some(value) = wrapped_text(track, key, max_length, false) {
                            clean.insert(key.to_string(), json!(value));
                        }
                    }
                    if let Some(duration) = number(track, "duration").filter(|value| *value > 0.0) {
                        clean.insert("duration".to_string(), js_number(duration));
                    }
                    clean.insert("plays".to_string(), js_number(plays));
                    clean.insert("seconds".to_string(), js_number(seconds));
                    clean.insert("lastPlayed".to_string(), js_number(last_played));
                    Some((id.clone(), plays, seconds, last_played, Value::Object(clean)))
                })
                .collect::<Vec<_>>();
            tracks.sort_by(|left, right| {
                right
                    .3
                    .total_cmp(&left.3)
                    .then_with(|| right.1.total_cmp(&left.1))
                    .then_with(|| right.2.total_cmp(&left.2))
            });
            let mut cleaned_tracks = Map::new();
            for (id, _, _, _, track) in tracks.into_iter().take(5_000) {
                cleaned_tracks.insert(id, track);
            }
            cleaned_years.insert(
                year,
                json!({
                    "tracks":Value::Object(cleaned_tracks),
                    "nonMusicSeconds":js_number(number(record, "nonMusicSeconds").unwrap_or(0.0).max(0.0)),
                    "hours":wrapped_buckets(record.get("hours"), 24),
                    "months":wrapped_buckets(record.get("months"), 12),
                }),
            );
        }
        if !cleaned_years.is_empty() {
            out.insert("wrappedYearly".to_string(), Value::Object(cleaned_years));
        }
    }
    if let Some(ages) = source.get("wrappedAge").and_then(Value::as_object) {
        let mut ages = ages
            .iter()
            .filter_map(|(year, value)| {
                if year.len() != 4 || !year.bytes().all(|byte| byte.is_ascii_digit()) {
                    return None;
                }
                let age = value
                    .as_f64()
                    .filter(|age| age.is_finite() && *age >= 0.0 && *age <= 150.0)?;
                Some((year.clone(), age))
            })
            .collect::<Vec<_>>();
        ages.sort_by(|left, right| right.0.cmp(&left.0));
        let mut cleaned = Map::new();
        for (year, age) in ages.into_iter().take(100) {
            cleaned.insert(year, js_number(age.round()));
        }
        if !cleaned.is_empty() {
            out.insert("wrappedAge".to_string(), Value::Object(cleaned));
        }
    }
    if let Some(meta) = source
        .get("wrappedMetaCache")
        .and_then(|value| clean_wrapped_meta(value, millis() as f64))
    {
        out.insert("wrappedMetaCache".to_string(), meta);
    }
    out
}

fn clean_bundle(value: &Value) -> Map<String, Value> {
    let empty = Map::new();
    let source = value.as_object().unwrap_or(&empty);
    let mut out = Map::new();
    if let Some(key) = source
        .get("youtube")
        .and_then(Value::as_object)
        .and_then(|record| record.get("apiKey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| {
            key.len() == 39
                && key.starts_with("AIza")
                && key[4..]
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
    {
        out.insert("youtube".to_string(), json!({"apiKey":key}));
    }
    let format = match source.get("audioFormat") {
        None | Some(Value::Null) => Some("opus"),
        Some(Value::String(value)) if value.is_empty() => Some("opus"),
        Some(Value::String(value)) if value == "aac" => Some("aac"),
        Some(Value::String(value)) if value == "opus" => Some("opus"),
        _ => None,
    };
    if let Some(format) = format {
        out.insert("audioFormat".to_string(), json!(format));
    }
    if let Some(eq) = source.get("eq").and_then(Value::as_array) {
        let values = (0..8)
            .map(|index| {
                eq.get(index)
                    .and_then(Value::as_f64)
                    .filter(|value| value.is_finite())
                    .unwrap_or(0.0)
                    .clamp(-20.0, 20.0)
            })
            .map(js_number)
            .collect::<Vec<_>>();
        if values.iter().any(|value| value.as_f64() != Some(0.0)) {
            out.insert("eq".to_string(), json!(values));
        }
    }
    if let Some(remix) = source
        .get("remix")
        .and_then(|value| clean_remix(value, true))
    {
        out.insert("remix".to_string(), remix);
    }
    if let Some(records) = source.get("trackRemix").and_then(Value::as_object) {
        let mut cleaned = Map::new();
        for (id, value) in records {
            if cleaned.len() >= 500 {
                break;
            }
            if id.is_empty() || id.encode_utf16().count() > 200 || id.starts_with("blob:") {
                continue;
            }
            if let Some(remix) = clean_remix(value, false) {
                cleaned.insert(id.clone(), remix);
            }
        }
        if !cleaned.is_empty() {
            out.insert("trackRemix".to_string(), Value::Object(cleaned));
        }
    }
    if let Some(records) = source.get("history").and_then(Value::as_object) {
        let mut entries = records
            .iter()
            .filter_map(|(id, value)| {
                if id.is_empty() || id.encode_utf16().count() > 512 || id.starts_with("blob:") {
                    return None;
                }
                let record = value.as_object()?;
                let count = number(record, "count")?;
                let last_played = number(record, "lastPlayed")?;
                if count < 0.0 || count.fract() != 0.0 {
                    return None;
                }
                Some((id.clone(), count, last_played))
            })
            .collect::<Vec<_>>();
        entries.sort_by(|left, right| {
            right
                .1
                .total_cmp(&left.1)
                .then_with(|| right.2.total_cmp(&left.2))
        });
        let mut history = Map::new();
        // Same cap as api/device-keys MAX_HISTORY_ENTRIES.
        for (id, count, last_played) in entries.into_iter().take(MAX_HISTORY_ENTRIES) {
            history.insert(
                id,
                json!({"count":js_number(count),"lastPlayed":js_number(last_played)}),
            );
        }
        if !history.is_empty() {
            out.insert("history".to_string(), Value::Object(history));
        }
    }
    out.extend(clean_wrapped_fields(source));
    out
}

pub(crate) fn read_shared_settings(root: &Path) -> Option<Value> {
    let raw =
        fs::read_to_string(crate::media::musics_dir(root).join(".turkify-shared-settings.json"))
            .ok()?;
    serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}'))
        .ok()
        .filter(|value| value.is_object())
}

async fn device_keys(
    request: Request<Incoming>,
    root: &Path,
    state: &SettingsState,
) -> Response<ResponseBody> {
    if request.method() == Method::GET {
        if !is_host_request(&request) && !crate::share_gateway::read_share_state(root) {
            return json_response(
                StatusCode::FORBIDDEN,
                json!({"error":"Paylasim kapali."}),
                false,
            );
        }
        let pulled = read_shared_settings(root);
        let bundle = if query_value(&request, "pulled").as_deref() == Some("1") {
            pulled
        } else {
            state.staged.lock().unwrap().clone().or(pulled)
        };
        return json_response(StatusCode::OK, json!({"bundle":bundle}), true);
    }
    if let Some(rejected) = host_rejection(&request) {
        return rejected;
    }
    let body = match parse_json(request, MAX_JSON_BYTES).await {
        Ok(body) => body,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Gecersiz istek govdesi."}),
                false,
            )
        }
    };
    let empty = json!({});
    let bundle = clean_bundle(body.get("state").unwrap_or(&empty));
    if bundle.is_empty() {
        *state.staged.lock().unwrap() = None;
        return json_response(StatusCode::OK, json!({"staged":false}), true);
    }
    *state.staged.lock().unwrap() = Some(Value::Object(bundle));
    json_response(StatusCode::OK, json!({"staged":true}), true)
}

pub fn server_stop(request: &Request<Incoming>) -> Response<ResponseBody> {
    if let Some(rejected) = host_rejection(request) {
        return rejected;
    }
    json_response(StatusCode::OK, json!({"ok":true,"stopping":true}), false)
}

pub async fn handle_settings_request(
    request: Request<Incoming>,
    root: &Path,
    state: &SettingsState,
) -> Option<Response<ResponseBody>> {
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    match (method, path.as_str()) {
        (Method::GET, "/api/server") => Some(server_status(&request, state.started_at_ms)),
        (Method::GET, "/api/server/pair") => Some(pair(&request)),
        (Method::PUT, "/api/app-handoff") => Some(handoff(request, root).await),
        (Method::GET | Method::PUT, "/api/download-dir") => Some(download_dir(request, root).await),
        (Method::GET | Method::PUT, "/api/devices") => Some(devices(request, root).await),
        (Method::GET | Method::PUT, "/api/device-keys") => {
            Some(device_keys(request, root, state).await)
        }
        _ => None,
    }
}

#[cfg(windows)]
fn recycle_files(paths: &[PathBuf]) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_SILENT, FO_DELETE, SHFILEOPSTRUCTW,
    };
    let mut wide = Vec::new();
    for path in paths {
        wide.extend(path.as_os_str().encode_wide());
        wide.push(0);
    }
    wide.push(0);
    let mut operation = SHFILEOPSTRUCTW::default();
    operation.wFunc = FO_DELETE;
    operation.pFrom = wide.as_ptr();
    operation.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT) as u16;
    let code = unsafe { SHFileOperationW(&mut operation) };
    if code != 0 {
        return Err(io::Error::new(
            io::ErrorKind::Other,
            format!("Geri Dönüşüm Kutusu hatası: {code}"),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn recycle_media(dir: &Path, failures: &mut Vec<String>) {
    fn collect(dir: &Path, paths: &mut Vec<PathBuf>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                collect(&path, paths);
                continue;
            }
            if !entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
            {
                continue;
            }
            let extension = path
                .extension()
                .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
                .unwrap_or_default();
            if crate::media::content_type(&extension).is_some() {
                paths.push(path);
            }
        }
    }
    let mut paths = Vec::new();
    collect(dir, &mut paths);
    if !paths.is_empty() {
        if let Err(error) = recycle_files(&paths) {
            failures.push(error.to_string());
        }
    }
}

#[cfg(not(windows))]
fn recycle_media(_dir: &Path, _failures: &mut Vec<String>) {}

fn delete_user_data(root: &Path) -> io::Result<crate::data_delete::DeleteResult> {
    let data_root = crate::playback_api::data_dir(root);
    let musics = crate::media::musics_dir(root);
    let home = home_dir();
    let download_dir = PathBuf::from(read_download_dir(&data_root).0);
    let cookies_override = env::var_os("TURKIFY_COOKIES").map(PathBuf::from);
    let migration_sources = crate::migration::old_candidates(root, &data_root);
    let mut recycle_failures = Vec::new();
    if musics.is_dir() {
        recycle_media(&musics, &mut recycle_failures);
    }
    let mut result = crate::data_delete::delete_user_data(
        root,
        &data_root,
        &musics,
        &home,
        Some(&download_dir),
        cookies_override.as_deref(),
        migration_sources,
        Vec::new(),
    )?;
    if !recycle_failures.is_empty() {
        for error in recycle_failures {
            result.failures.push(crate::data_delete::Failure {
                path: musics.clone(),
                error,
            });
        }
        result.ok = result.failures.is_empty()
            && result.rejected.is_empty()
            && !crate::data_delete::profile_delete_blocks_success(&result.profile_state);
    }
    Ok(result)
}

pub async fn handle_data_delete(
    request: Request<Incoming>,
    root: &Path,
    app: &AppHandle,
    download: &Arc<DownloadShared>,
) -> Response<ResponseBody> {
    if request.method() != Method::POST {
        return json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            json!({"error":"Bu yöntem desteklenmiyor."}),
            false,
        );
    }
    if let Some(rejected) = host_rejection(&request) {
        return rejected;
    }
    let shell = app.state::<crate::ShellState>();
    shell.stop_active_work();
    download.stop_all();
    match delete_user_data(root) {
        Ok(result) if result.ok => json_response(
            StatusCode::OK,
            json!({
                "ok": true,
                "deleted": true,
                "profilePending": !result.profile_dirs.is_empty(),
                "profileState": result.profile_state,
                "deletedCount": result.deleted.len(),
                "preserved": result.preserved,
                "rejected": result.rejected,
            }),
            false,
        ),
        Ok(result) => {
            let detail = result
                .failures
                .iter()
                .map(|failure| format!("{}: {}", failure.path.display(), failure.error))
                .chain(
                    result
                        .rejected
                        .iter()
                        .map(|entry| format!("{}: {}", entry.path.display(), entry.reason)),
                )
                .collect::<Vec<_>>()
                .join("; ");
            json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({
                    "ok": false,
                    "error": format!("Bazı dosyalar silinemedi: {detail}"),
                    "failures": result.failures,
                    "rejected": result.rejected,
                    "profileState": result.profile_state,
                }),
                false,
            )
        }
        Err(error) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"ok": false, "error": error.to_string()}),
            false,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn set_test_home(home: &Path) -> (Option<std::ffi::OsString>, Option<std::ffi::OsString>) {
        let userprofile = env::var_os("USERPROFILE");
        let home_env = env::var_os("HOME");
        env::set_var("USERPROFILE", home);
        env::set_var("HOME", home);
        (userprofile, home_env)
    }

    fn restore_test_home(saved: (Option<std::ffi::OsString>, Option<std::ffi::OsString>)) {
        match saved.0 {
            Some(value) => env::set_var("USERPROFILE", value),
            None => env::remove_var("USERPROFILE"),
        }
        match saved.1 {
            Some(value) => env::set_var("HOME", value),
            None => env::remove_var("HOME"),
        }
    }

    #[test]
    fn device_urls_are_origins_and_reject_unsafe_targets() {
        assert_eq!(
            normalize_device_url("localhost:3410/path").as_deref(),
            Some("http://localhost:3410")
        );
        assert_eq!(
            normalize_device_url("https://user:pass@example.com/x"),
            None
        );
        assert_eq!(normalize_device_url("file:///tmp/x"), None);
        assert_eq!(normalize_device_url("http://169.254.1.2:3400"), None);
    }

    #[test]
    fn handoff_rules_cover_key_count_prefix_and_values() {
        assert!(parse_handoff_entries(&json!({"turkify:eq:v1":"[0]"})).is_some());
        assert!(parse_handoff_entries(&json!({"other":"x"})).is_none());
        assert!(parse_handoff_entries(&json!({"turkify:x":1})).is_none());
    }

    #[test]
    fn bundle_sanitizes_and_drops_default_effects() {
        let bundle = clean_bundle(&json!({
            "audioFormat":"aac",
            "eq":[0,0,0,0,0,0,0,0],
            "remix":{"speed":1,"reverb":0,"bass":0},
            "history":{"download-a":{"count":2,"lastPlayed":4}}
        }));
        assert_eq!(bundle.get("audioFormat"), Some(&json!("aac")));
        assert!(bundle.get("eq").is_none());
        assert!(bundle.get("remix").is_none());
        assert!(bundle.get("history").is_some());
    }

    #[test]
    fn invalid_audio_format_types_do_not_become_the_default() {
        let bundle = clean_bundle(&json!({"audioFormat":42}));
        assert!(bundle.get("audioFormat").is_none());
        assert!(bundle.is_empty());
    }

    #[test]
    fn stored_token_lookup_uses_the_matching_url() {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("device-token-test-{}", std::process::id()));
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        env::set_var("TURKIFY_DATA_DIR", &root);
        fs::write(root.join(".turkify-devices.json"), serde_json::to_string(&json!({
            "devices":[
                {"id":"url-match","name":"URL","url":"http://localhost:3410","token":"token-token-aaaa"},
                {"id":"wanted","name":"ID","url":"http://other:3410","token":"token-token-bbbb"}
            ],
            "mainUrl":""
        })).unwrap()).unwrap();
        write_devices(
            &root,
            &json!({
                "devices":[{"id":"wanted","name":"Next","url":"http://localhost:3410"}],
                "mainUrl":""
            }),
        )
        .unwrap();
        let stored = read_devices(&root).unwrap();
        assert_eq!(stored.devices[0].token.as_deref(), Some("token-token-aaaa"));
        env::remove_var("TURKIFY_DATA_DIR");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn linux_port_is_this_machine_and_main_port_is_not() {
        assert!(this_machine("http://localhost:3402"));
        assert!(!this_machine("http://localhost:3400"));
    }

    #[test]
    fn a_hostname_that_only_starts_with_127_is_not_loopback() {
        assert!(!this_machine("http://127.evil.example:3402"));
    }

    #[test]
    fn constant_time_token_comparison_handles_length_and_value() {
        assert!(tokens_match("abcdef", "abcdef"));
        assert!(!tokens_match("abcde", "abcdef"));
        assert!(!tokens_match("abcdeg", "abcdef"));
    }

    #[test]
    fn delete_preserves_install_and_recreates_first_run_marker() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("delete-install-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("Musics")).unwrap();
        fs::write(root.join("Musics").join("song.mp3"), b"song").unwrap();
        fs::write(root.join("Musics").join("cover.jpg"), b"cover").unwrap();
        fs::write(root.join("Musics").join(".turkify-meta.json"), "{}").unwrap();
        fs::write(root.join(".turkify-devices.json"), "{}").unwrap();
        fs::create_dir_all(root.join(".runtime")).unwrap();
        fs::write(root.join(".runtime").join("lan-token"), "t").unwrap();
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app").join("package.json"), "{}").unwrap();
        fs::write(root.join("turkify-desktop"), b"binary").unwrap();
        let home = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        let saved_home = set_test_home(&home);
        env::set_var("TURKIFY_DATA_DIR", &root);

        delete_user_data(&root).unwrap();

        assert!(!root.join("Musics").exists());
        assert!(!root.join(".turkify-devices.json").exists());
        assert!(!root.join(".runtime").join("lan-token").exists());
        assert!(root.join("app").join("package.json").is_file());
        assert!(root.join("turkify-desktop").is_file());
        assert!(root.join(".runtime").join("migration-v1.json").is_file());
        env::remove_var("TURKIFY_DATA_DIR");
        restore_test_home(saved_home);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn delete_separate_data_root_removes_only_that_root() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("delete-app-{}", std::process::id()));
        let data = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("delete-data-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&data);
        fs::create_dir_all(root.join("app")).unwrap();
        fs::write(root.join("app").join("package.json"), "{}").unwrap();
        fs::create_dir_all(data.join("Musics")).unwrap();
        fs::write(data.join("Musics").join("song.mp3"), b"song").unwrap();
        fs::write(data.join(".turkify-devices.json"), "{}").unwrap();
        let home = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        let saved_home = set_test_home(&home);
        env::set_var("TURKIFY_DATA_DIR", &data);

        delete_user_data(&root).unwrap();

        assert!(!data.join("Musics").exists());
        assert!(!data.join(".turkify-devices.json").exists());
        assert!(data.join(".runtime").join("migration-v1.json").is_file());
        assert!(root.join("app").join("package.json").is_file());
        env::remove_var("TURKIFY_DATA_DIR");
        restore_test_home(saved_home);
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(data).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn delete_reports_unix_failure_instead_of_claiming_success() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("delete-fail-unix-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".runtime"), b"not-a-directory").unwrap();
        let home = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        let saved_home = set_test_home(&home);
        env::set_var("TURKIFY_DATA_DIR", &root);
        let result = delete_user_data(&root);
        assert!(result.is_err());
        assert!(root.join(".runtime").is_file());
        env::remove_var("TURKIFY_DATA_DIR");
        restore_test_home(saved_home);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn delete_reports_failure_instead_of_claiming_success() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("delete-fail-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let target = root.join(".turkify-devices.json");
        fs::write(&target, b"{}").unwrap();
        let mut permissions = fs::metadata(&target).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&target, permissions).unwrap();
        let home = root.join("profile");
        fs::create_dir_all(&home).unwrap();
        let saved_home = set_test_home(&home);
        env::set_var("TURKIFY_DATA_DIR", &root);

        #[cfg(windows)]
        let handle = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&target)
                .unwrap()
        };
        let result = delete_user_data(&root).unwrap();
        #[cfg(windows)]
        drop(handle);

        assert!(!result.ok);
        assert!(target.exists());
        env::remove_var("TURKIFY_DATA_DIR");
        restore_test_home(saved_home);
        let mut permissions = fs::metadata(&target).unwrap().permissions();
        permissions.set_readonly(false);
        fs::set_permissions(&target, permissions).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}
