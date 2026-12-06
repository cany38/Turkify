use std::env;
use std::fs;
use std::io;
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use futures_util::StreamExt;
use http::header::{
    HeaderValue, CACHE_CONTROL, CONNECTION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
};
use http_body_util::{BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tauri::async_runtime::JoinHandle;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::library::share_library_state;
use crate::media::{parse_range, BodyError, RangeResult, ResponseBody};
use crate::settings_api::{
    atomic_write, cookie, host_rejection, read_shared_settings, tokens_match, SettingsState,
};

struct GatewayInner {
    port: u16,
    started_at_ms: u64,
    last_error: Option<String>,
    shutdown: Option<watch::Sender<bool>>,
    task: Option<JoinHandle<()>>,
}

pub struct ShareGateway {
    inner: tokio::sync::Mutex<GatewayInner>,
}

impl ShareGateway {
    pub fn new() -> Self {
        Self {
            inner: tokio::sync::Mutex::new(GatewayInner {
                port: 0,
                started_at_ms: 0,
                last_error: None,
                shutdown: None,
                task: None,
            }),
        }
    }

    pub async fn status(&self, root: &Path, parsed: bool) -> Value {
        let inner = self.inner.lock().await;
        let running = inner.shutdown.is_some();
        let enabled = read_share_state(root) && running;
        let port = if running {
            inner.port
        } else {
            preferred_port()
        };
        let address = lan_share_address();
        let url = if enabled {
            address
                .as_ref()
                .map(|address| format!("http://{address}:{port}"))
        } else {
            None
        };
        let pairing_url = if enabled {
            match (&url, ensure_lan_token(root).await.ok()) {
                (Some(url), Some(token)) => Some(format!("{url}/?token={token}")),
                _ => None,
            }
        } else {
            None
        };
        let uptime = if enabled {
            millis().saturating_sub(inner.started_at_ms) / 1000
        } else {
            0
        };
        let mut value = json!({
            "enabled":enabled,"port":port,"address":address,"url":url,
            "pairingUrl":pairing_url,"uptimeSeconds":uptime
        });
        if parsed {
            value.as_object_mut().unwrap().insert(
                "error".to_string(),
                inner
                    .last_error
                    .clone()
                    .map(Value::String)
                    .unwrap_or(Value::Null),
            );
        } else if let Some(error) = &inner.last_error {
            value
                .as_object_mut()
                .unwrap()
                .insert("error".to_string(), json!(error));
        }
        value
    }

    pub async fn start(
        self: &Arc<Self>,
        root: &Path,
        settings: Arc<SettingsState>,
    ) -> Result<u16, String> {
        let mut inner = self.inner.lock().await;
        if inner.shutdown.is_some() {
            // Repair a stale on-disk flag (e.g. a previous stop wrote false
            // after this socket was already open) instead of returning early.
            let _ = write_share_state(root, true);
            return Ok(inner.port);
        }
        write_share_state(root, true).map_err(|error| error.to_string())?;
        ensure_lan_token(root)
            .await
            .map_err(|error| error.to_string())?;
        let preferred = preferred_port();
        let mut in_use = 0;
        let mut permission = 0;
        let mut other: Option<io::Error> = None;
        let mut other_count = 0;
        for offset in 0..8 {
            let candidate = preferred + offset;
            match TcpListener::bind((Ipv4Addr::UNSPECIFIED, candidate)).await {
                Ok(listener) => {
                    let (shutdown, receiver) = watch::channel(false);
                    let started_at = millis();
                    let task = tauri::async_runtime::spawn(run_gateway(
                        listener,
                        receiver,
                        root.to_path_buf(),
                        settings,
                        started_at,
                    ));
                    inner.port = candidate;
                    inner.started_at_ms = started_at;
                    inner.last_error = None;
                    inner.shutdown = Some(shutdown);
                    inner.task = Some(task);
                    return Ok(candidate);
                }
                Err(error) if error.kind() == io::ErrorKind::AddrInUse => in_use += 1,
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => permission += 1,
                Err(error) => {
                    other_count += 1;
                    if other.is_none() {
                        other = Some(error);
                    }
                }
            }
        }
        let _ = write_share_state(root, false);
        let message = if in_use > 0 && in_use >= 8 - other_count {
            format!("Port çakışması: {preferred}-{} portları başka bir uygulama veya servis tarafından kullanılıyor. Lütfen çakışan uygulamayı kapatın veya portu serbest bırakın.", preferred + 7)
        } else if permission > 0 {
            format!("Güvenlik duvarı veya yetki engeli: 0.0.0.0:{preferred} portu açılamadı. Windows Defender Güvenlik Duvarı izinlerini kontrol edin veya uygulamayı yönetici olarak çalıştırın.")
        } else if let Some(error) = other {
            format!("Ağ geçidi başlatılamadı: {error}")
        } else {
            "Port açılamadı.".to_string()
        };
        inner.last_error = Some(message.clone());
        Err(message)
    }

    pub async fn stop(&self, root: &Path) -> io::Result<()> {
        // Hold the lock across the whole transition: releasing it before the
        // final state write let a concurrent start open a new socket, only for
        // this stop to mark sharing disabled afterwards.
        let mut inner = self.inner.lock().await;
        inner.port = 0;
        let shutdown = inner.shutdown.take();
        let task = inner.task.take();
        if let Some(shutdown) = shutdown {
            let _ = shutdown.send(true);
        }
        if let Some(task) = task {
            let _ = tokio::time::timeout(Duration::from_secs(1), task).await;
        }
        write_share_state(root, false)
    }
}

fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn preferred_port() -> u16 {
    env::var("TURKIFY_SHARE_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|port| *port > 0)
        .unwrap_or(3401)
}

fn share_state_path(root: &Path) -> PathBuf {
    root.join(".runtime").join("lan-share.json")
}

pub(crate) fn read_share_state(root: &Path) -> bool {
    fs::read_to_string(share_state_path(root))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok())
        .and_then(|value| value.get("enabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

fn write_share_state(root: &Path, enabled: bool) -> io::Result<()> {
    let contents = serde_json::to_vec(&json!({"enabled":enabled,"updatedAt":millis()}))
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    atomic_write(&share_state_path(root), &contents)
}

fn valid_token(value: &str) -> bool {
    (16..=256).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

static LAN_TOKEN_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn read_valid_token(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let token = raw.trim();
    valid_token(token).then(|| token.to_string())
}

async fn ensure_lan_token(root: &Path) -> io::Result<String> {
    let _guard = LAN_TOKEN_LOCK.lock().await;
    let path = root.join(".runtime").join("lan-token");
    if let Some(token) = read_valid_token(&path) {
        return Ok(token);
    }
    let fresh = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(mut file) => {
            use std::io::Write;
            file.write_all(fresh.as_bytes())?;
            file.sync_all().ok();
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    for _ in 0..50 {
        if let Some(token) = read_valid_token(&path) {
            return Ok(token);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    atomic_write(&path, fresh.as_bytes())?;
    // A concurrent repair may have written a different token; the value the
    // caller pairs with must be the one that actually stayed on disk.
    Ok(read_valid_token(&path).unwrap_or(fresh))
}

fn shareable_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
}

fn trusted_peer(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_loopback() || shareable_ipv4(ip),
        IpAddr::V6(ip) if ip.is_loopback() => true,
        IpAddr::V6(ip) => ip.to_ipv4_mapped().map(shareable_ipv4).unwrap_or(false),
    }
}

fn lan_share_address() -> Option<String> {
    let mut candidates = if_addrs::get_if_addrs()
        .ok()?
        .into_iter()
        .filter_map(|interface| {
            let if_addrs::IfAddr::V4(address) = interface.addr else {
                return None;
            };
            let ip = address.ip;
            if ip.is_loopback() || !shareable_ipv4(ip) {
                return None;
            }
            let rank = if virtual_adapter(&interface.name) {
                2
            } else if ip.octets()[0] == 100 {
                1
            } else {
                0
            };
            Some((rank, ip.to_string()))
        })
        .collect::<Vec<_>>();
    candidates.sort_by_key(|(rank, _)| *rank);
    candidates.into_iter().next().map(|(_, address)| address)
}

fn virtual_adapter(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    [
        "vethernet",
        "wsl",
        "hyper-v",
        "docker",
        "virtualbox",
        "vbox",
        "vmware",
        "virbr",
        "veth",
        "br-",
        "wireguard",
        "openvpn",
        "wintun",
        "zerotier",
        "nordlynx",
        "protonvpn",
        "mullvad",
        "anyconnect",
        "fortinet",
        "fortissl",
        "globalprotect",
        "tap-windows",
    ]
    .iter()
    .any(|part| name.contains(part))
}

fn empty(bytes: Bytes) -> ResponseBody {
    Full::new(bytes)
        .map_err(|never| match never {})
        .boxed_unsync()
}

fn gateway_json(status: StatusCode, value: Value, head: bool) -> Response<ResponseBody> {
    let text = serde_json::to_vec(&value).unwrap();
    let length = text.len();
    let mut response = Response::new(empty(if head {
        Bytes::new()
    } else {
        Bytes::from(text)
    }));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response.headers_mut().insert(
        CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).unwrap(),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(CONNECTION, HeaderValue::from_static("close"));
    response
}

fn gateway_error(status: StatusCode, message: &str, head: bool) -> Response<ResponseBody> {
    gateway_json(status, json!({"error":message}), head)
}

async fn run_gateway(
    listener: TcpListener,
    mut shutdown: watch::Receiver<bool>,
    root: PathBuf,
    settings: Arc<SettingsState>,
    started_at_ms: u64,
) {
    loop {
        let accepted = tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_ok() && *shutdown.borrow() { break; }
                continue;
            }
            accepted = listener.accept() => accepted,
        };
        let Ok((stream, peer)) = accepted else {
            continue;
        };
        if !trusted_peer(peer.ip()) {
            continue;
        }
        let root = root.clone();
        let settings = settings.clone();
        tauri::async_runtime::spawn(async move {
            let service = service_fn(move |request| {
                let root = root.clone();
                let settings = settings.clone();
                async move {
                    let response =
                        handle_gateway_request(request, &root, &settings, started_at_ms).await;
                    Ok::<_, std::convert::Infallible>(response)
                }
            });
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .await;
        });
    }
}

async fn handle_gateway_request(
    request: Request<Incoming>,
    root: &Path,
    settings: &SettingsState,
    started_at_ms: u64,
) -> Response<ResponseBody> {
    let head = request.method() == Method::HEAD;
    if request.method() != Method::GET && !head {
        return gateway_error(
            StatusCode::METHOD_NOT_ALLOWED,
            "Yalnizca okuma istekleri kabul edilir.",
            false,
        );
    }
    let path = request.uri().path();
    if path == "/api/server" {
        return gateway_json(
            StatusCode::OK,
            json!({
                "running":true,"device":"windows","uptimeSeconds":millis().saturating_sub(started_at_ms) / 1000
            }),
            head,
        );
    }
    let presented = cookie(&request, "turkify_lan");
    let token = if read_share_state(root) {
        ensure_lan_token(root).await.ok()
    } else {
        None
    };
    if token.is_none()
        || presented
            .as_deref()
            .zip(token.as_deref())
            .map(|(left, right)| tokens_match(left, right))
            != Some(true)
    {
        return gateway_error(StatusCode::FORBIDDEN, "Eslesme anahtari gerekli.", head);
    }
    match path {
        "/api/media/list" => serve_track_list(root, head).await,
        "/api/library" => gateway_json(
            StatusCode::OK,
            json!({"state":share_library_state(root)}),
            head,
        ),
        "/api/device-keys" => {
            let bundle = settings
                .staged
                .lock()
                .unwrap()
                .clone()
                .or_else(|| read_shared_settings(root));
            gateway_json(StatusCode::OK, json!({"bundle":bundle}), head)
        }
        "/api/media" => serve_file(&request, root, head).await,
        _ => gateway_error(StatusCode::NOT_FOUND, "Bu adres yok.", head),
    }
}

async fn serve_track_list(root: &Path, head: bool) -> Response<ResponseBody> {
    let musics = crate::media::musics_dir(root);
    let entries = match fs::read_dir(&musics) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return gateway_json(StatusCode::OK, json!([]), head);
        }
        Err(_) => {
            return gateway_error(StatusCode::INTERNAL_SERVER_ERROR, "Liste okunamadi.", head)
        }
    };
    let meta = crate::track_meta::read_track_meta(&musics);
    let empty = json!({});
    let mut items = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if file_name.starts_with('.') {
            continue;
        }
        let extension = Path::new(&file_name)
            .extension()
            .map(|value| value.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(
            extension.as_str(),
            "mp3"
                | "m4a"
                | "opus"
                | "ogg"
                | "oga"
                | "webm"
                | "wav"
                | "flac"
                | "aac"
                | "mp4"
                | "m4v"
                | "mkv"
                | "mov"
        ) {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = fs::metadata(&path) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let stem = Path::new(&file_name)
            .file_stem()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        let record = meta.get(&file_name).unwrap_or(&empty);
        let mut cover = record
            .get("coverFile")
            .and_then(Value::as_str)
            .filter(|candidate| {
                !candidate.starts_with('.')
                    && Path::new(candidate)
                        .file_name()
                        .and_then(|name| name.to_str())
                        == Some(*candidate)
                    && musics.join(candidate).is_file()
            })
            .map(str::to_string);
        if cover.is_none() {
            for image in ["jpg", "jpeg", "png", "webp"] {
                let sibling = format!("{stem}.{image}");
                if musics.join(&sibling).is_file() {
                    cover = Some(sibling);
                    break;
                }
            }
        }
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        let mut item = serde_json::Map::new();
        item.insert("fileName".to_string(), json!(file_name));
        item.insert(
            "title".to_string(),
            record
                .get("title")
                .and_then(Value::as_str)
                .filter(|title| !title.is_empty())
                .map(|title| json!(title))
                .unwrap_or_else(|| json!(stem)),
        );
        item.insert(
            "artist".to_string(),
            record
                .get("artist")
                .and_then(Value::as_str)
                .map(|value| json!(value))
                .unwrap_or_else(|| json!("")),
        );
        item.insert(
            "album".to_string(),
            record
                .get("album")
                .and_then(Value::as_str)
                .map(|value| json!(value))
                .unwrap_or_else(|| json!("")),
        );
        item.insert("size".to_string(), json!(metadata.len()));
        item.insert(
            "modifiedAt".to_string(),
            crate::settings_api::js_number(modified),
        );
        if let Some(origin) = record
            .get("origin")
            .and_then(Value::as_str)
            .filter(|origin| matches!(*origin, "spotify" | "youtube"))
        {
            item.insert("origin".to_string(), json!(origin));
        }
        if let Some(cover) = cover {
            item.insert("coverFile".to_string(), json!(cover));
        }
        if let Some(id) = record
            .get("externalId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        {
            item.insert("externalId".to_string(), json!(id));
        }
        if let Some(id) = record
            .get("libraryId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        {
            item.insert("libraryId".to_string(), json!(id));
        }
        items.push((modified, Value::Object(item)));
    }
    items.sort_by(|left, right| right.0.total_cmp(&left.0));
    gateway_json(
        StatusCode::OK,
        Value::Array(items.into_iter().map(|(_, item)| item).collect()),
        head,
    )
}

fn safe_child_name(requested: Option<String>) -> Option<String> {
    let name = requested?.trim().to_string();
    if name.is_empty() || name.encode_utf16().count() > 255 || name.starts_with('.') {
        return None;
    }
    if Path::new(&name).file_name().and_then(|name| name.to_str()) != Some(name.as_str()) {
        return None;
    }
    Some(name)
}

fn share_content_type(name: &str) -> Option<&'static str> {
    let extension = Path::new(name)
        .extension()?
        .to_string_lossy()
        .to_ascii_lowercase();
    Some(match extension.as_str() {
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "opus" => "audio/opus",
        "ogg" | "oga" => "audio/ogg",
        "webm" => "audio/webm",
        "wav" => "audio/wav",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "mp4" => "video/mp4",
        "m4v" => "video/x-m4v",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        _ => return None,
    })
}

fn media_response(
    status: StatusCode,
    content_type: &str,
    cache: &str,
    length: u64,
    range: Option<String>,
    body: ResponseBody,
) -> Response<ResponseBody> {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_str(content_type).unwrap());
    response.headers_mut().insert(
        http::header::ACCEPT_RANGES,
        HeaderValue::from_static("bytes"),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_str(cache).unwrap());
    response
        .headers_mut()
        .insert(CONNECTION, HeaderValue::from_static("close"));
    response.headers_mut().insert(
        CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).unwrap(),
    );
    if let Some(range) = range {
        response
            .headers_mut()
            .insert(CONTENT_RANGE, HeaderValue::from_str(&range).unwrap());
    }
    response
}

fn stream_error_response(
    status: StatusCode,
    content_type: &str,
    cache: &str,
    length: u64,
    range: Option<String>,
    error: io::Error,
) -> Response<ResponseBody> {
    let stream = futures_util::stream::once(async move { Err::<(), io::Error>(error) });
    let body = StreamBody::new(stream.map(|result| {
        result
            .map(|_| Frame::data(Bytes::new()))
            .map_err(|error| Box::new(error) as BodyError)
    }))
    .boxed_unsync();
    media_response(status, content_type, cache, length, range, body)
}

async fn serve_file(
    request: &Request<Incoming>,
    root: &Path,
    head: bool,
) -> Response<ResponseBody> {
    let requested = request.uri().query().and_then(|query| {
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(key, _)| key == "f")
            .map(|(_, value)| value.into_owned())
    });
    let Some(name) = safe_child_name(requested) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Dosya adi gerekli.", head);
    };
    let Some(content_type) = share_content_type(&name) else {
        return gateway_error(StatusCode::BAD_REQUEST, "Desteklenmeyen dosya turu.", head);
    };
    let path = crate::media::musics_dir(root).join(&name);
    let Ok(metadata) = tokio::fs::metadata(&path).await else {
        return gateway_error(StatusCode::NOT_FOUND, "Dosya bulunamadi.", head);
    };
    if !metadata.is_file() {
        return gateway_error(StatusCode::NOT_FOUND, "Dosya bulunamadi.", head);
    }
    let size = metadata.len();
    if size == 0 {
        return gateway_error(StatusCode::NOT_FOUND, "Dosya okunamadi.", head);
    }
    let extension = Path::new(&name)
        .extension()
        .map(|value| value.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let video = matches!(extension.as_str(), "mp4" | "m4v" | "webm" | "mkv" | "mov");
    let limit = if video {
        4096 * 1024 * 1024
    } else {
        200 * 1024 * 1024
    };
    if size > limit {
        return gateway_error(StatusCode::PAYLOAD_TOO_LARGE, "Dosya cok buyuk.", head);
    }
    let cache = if content_type.starts_with("image/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    let range = request
        .headers()
        .get(http::header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(|value| parse_range(value, size));
    let (status, start, length, content_range) = match range {
        Some(RangeResult::Unsatisfiable) => {
            return media_response(
                StatusCode::RANGE_NOT_SATISFIABLE,
                content_type,
                cache,
                0,
                Some(format!("bytes */{size}")),
                empty(Bytes::new()),
            );
        }
        Some(RangeResult::Partial { start, end }) => (
            StatusCode::PARTIAL_CONTENT,
            start,
            end - start + 1,
            Some(format!("bytes {start}-{end}/{size}")),
        ),
        _ => (StatusCode::OK, 0, size, None),
    };
    if head {
        return media_response(
            status,
            content_type,
            cache,
            length,
            content_range,
            empty(Bytes::new()),
        );
    }
    let (mut file, stream_error) = match tokio::fs::File::open(&path).await {
        Ok(file) => (Some(file), None),
        Err(error) => (None, Some(error)),
    };
    if let Some(file) = &mut file {
        if start > 0 {
            if let Err(error) = file.seek(std::io::SeekFrom::Start(start)).await {
                return stream_error_response(
                    status,
                    content_type,
                    cache,
                    length,
                    content_range,
                    error,
                );
            }
        }
    }
    if let Some(error) = stream_error {
        return stream_error_response(status, content_type, cache, length, content_range, error);
    }
    let stream = tokio_util::io::ReaderStream::new(
        file.expect("file was checked before streaming")
            .take(length),
    );
    let body = StreamBody::new(stream.map(|chunk| {
        chunk
            .map(Frame::data)
            .map_err(|error| Box::new(error) as BodyError)
    }))
    .boxed_unsync();
    media_response(status, content_type, cache, length, content_range, body)
}

pub async fn handle_lan_server(
    request: Request<Incoming>,
    root: &Path,
    settings: Arc<SettingsState>,
    gateway: Arc<ShareGateway>,
) -> Response<ResponseBody> {
    if request.method() == Method::GET {
        let status = gateway.status(root, true).await;
        return crate::settings_api::json_response(StatusCode::OK, status, true);
    }
    if let Some(rejected) = host_rejection(&request) {
        return rejected;
    }
    let body = match Limited::new(request.into_body(), 1024 * 1024)
        .collect()
        .await
    {
        Ok(body) => body.to_bytes(),
        Err(_) => {
            return crate::settings_api::json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Gecersiz istek govdesi."}),
                false,
            )
        }
    };
    let enabled = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|value| value.get("enabled").and_then(Value::as_bool));
    let Some(enabled) = enabled else {
        return crate::settings_api::json_response(
            StatusCode::BAD_REQUEST,
            json!({"error":"Gecersiz istek govdesi."}),
            false,
        );
    };
    let result = if enabled {
        gateway.start(root, settings).await.map(|_| ())
    } else {
        gateway.stop(root).await.map_err(|error| error.to_string())
    };
    if let Err(error) = result {
        return crate::settings_api::json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":error}),
            false,
        );
    }
    let status = gateway.status(root, false).await;
    crate::settings_api::json_response(StatusCode::OK, status, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_and_name_rules_stay_closed() {
        assert!(trusted_peer("127.0.0.1".parse().unwrap()));
        assert!(trusted_peer("192.168.1.8".parse().unwrap()));
        assert!(trusted_peer("100.64.1.8".parse().unwrap()));
        assert!(!trusted_peer("8.8.8.8".parse().unwrap()));
        assert_eq!(
            safe_child_name(Some("song.webm".to_string())).as_deref(),
            Some("song.webm")
        );
        assert_eq!(safe_child_name(Some("../song.webm".to_string())), None);
        assert_eq!(
            safe_child_name(Some(".turkify-meta.json".to_string())),
            None
        );
    }

    #[test]
    fn share_address_ranges_are_private_or_tailscale() {
        assert!(shareable_ipv4(Ipv4Addr::new(10, 0, 0, 2)));
        assert!(shareable_ipv4(Ipv4Addr::new(172, 20, 0, 2)));
        assert!(!shareable_ipv4(Ipv4Addr::new(172, 32, 0, 2)));
        assert!(shareable_ipv4(Ipv4Addr::new(100, 100, 0, 2)));
        assert!(!shareable_ipv4(Ipv4Addr::new(8, 8, 8, 8)));
    }

    #[tokio::test]
    async fn lan_token_is_created_once_and_returned_from_disk() {
        let root = std::env::temp_dir().join(format!(
            "turkify-token-create-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let first = ensure_lan_token(&root).await.unwrap();
        let second = ensure_lan_token(&root).await.unwrap();

        assert_eq!(first, second);
        let on_disk = read_valid_token(&root.join(".runtime").join("lan-token")).unwrap();
        assert_eq!(first, on_disk);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_partial_token_is_repaired_and_the_returned_value_matches_disk() {
        let root = std::env::temp_dir().join(format!(
            "turkify-token-repair-{}-{}",
            std::process::id(),
            line!()
        ));
        let runtime = root.join(".runtime");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&runtime).unwrap();
        fs::write(runtime.join("lan-token"), "short").unwrap();

        let token = ensure_lan_token(&root).await.unwrap();

        let on_disk = read_valid_token(&runtime.join("lan-token")).unwrap();
        assert_eq!(token, on_disk);
        assert!(valid_token(&token));
        fs::remove_dir_all(root).unwrap();
    }
}
