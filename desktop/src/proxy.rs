use std::env;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tauri::Manager;
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::codec_migration::handle_codec_migration_request;
use crate::download_api::{handle_download_request, DownloadShared};
use crate::instagram_api::handle_instagram_request;
use crate::library::handle_library_request;
use crate::library_write::handle_library_put;
use crate::media::{handle_media_request, ResponseBody};
use crate::media_delete::handle_media_delete;
use crate::media_list::handle_media_list;
use crate::media_save::{handle_media_save_request, MediaSaveState};
use crate::playback_api::{handle_playback_request, PlaybackState};
use crate::remix_save::{handle_remix_save_request, RemixState};
use crate::settings_api::{handle_settings_request, server_stop, SettingsState};
use crate::share_gateway::{handle_lan_server, ShareGateway};
use crate::spotify_api::{handle_spotify_request, SpotifyState};
use crate::transfer_api::handle_transfer_request;
use crate::transfer_archive::handle_transfer_export_request;
use crate::transfer_state::TransferState;
use crate::ui_vault::UiVault;
use crate::youtube_api::{handle_youtube_request, YoutubeState};

const DEFAULT_RUST_ROUTES_ENABLED: bool = true;

#[derive(Clone)]
struct ProxyState {
    app: tauri::AppHandle,
    runtime: PathBuf,
    install_root: PathBuf,
    ui: Arc<UiVault>,
    started: std::time::Instant,
    settings: Arc<SettingsState>,
    youtube: Arc<YoutubeState>,
    spotify: Arc<SpotifyState>,
    playback: Arc<PlaybackState>,
    download: Arc<DownloadShared>,
    media_save: Arc<MediaSaveState>,
    remix: Arc<RemixState>,
    transfer: Arc<TransferState>,
    share: Arc<ShareGateway>,
    stop: Option<Arc<dyn Fn() + Send + Sync + 'static>>,
}

fn host_is_local(host: &str) -> bool {
    let first = host
        .split(',')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if first.is_empty() {
        return false;
    }
    let bare = if first.starts_with('[') {
        first
            .split(']')
            .next()
            .unwrap_or(&first)
            .trim_start_matches('[')
            .to_string()
    } else {
        first.split(':').next().unwrap_or_default().to_string()
    };
    bare == "localhost"
        || bare == "::1"
        || bare == "0:0:0:0:0:0:0:1"
        || bare.ends_with(".localhost")
        || bare
            .parse::<std::net::Ipv4Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

pub(crate) fn needs_same_origin_gate(path: &str) -> bool {
    const PATHS: &[&str] = &[
        "/api/stream",
        "/api/media",
        "/api/media/list",
        "/api/library",
        "/api/devices",
        "/api/lan-server",
        "/api/download",
        "/api/format",
        "/api/search",
        "/api/suggest",
        "/api/youtube",
        "/api/instagram",
        "/api/spotify",
        "/api/wrapped",
        "/api/device-keys",
        "/api/download-dir",
        "/api/transfer",
        "/api/transfer-export",
        "/api/codec-migration",
        "/api/data/delete",
        "/api/server",
    ];
    let path = path.to_ascii_lowercase();
    if path == "/api/server/pair" {
        return false;
    }
    PATHS
        .iter()
        .any(|base| path == *base || path.starts_with(&format!("{base}/")))
}

fn text_rejection(text: &'static str) -> Response<ResponseBody> {
    let mut response = Response::new(
        Full::new(Bytes::from_static(text.as_bytes()))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = StatusCode::FORBIDDEN;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("text/plain;charset=UTF-8"),
    );
    response
}

fn ui_json_response(status: StatusCode, value: serde_json::Value) -> Response<ResponseBody> {
    let body = serde_json::to_vec(&value).unwrap_or_default();
    let mut response = Response::new(
        Full::new(Bytes::from(body))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/json"),
    );
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    response
}

fn request_guard(request: &Request<Incoming>) -> Option<Response<ResponseBody>> {
    if request.uri().path() == "/favicon.ico" {
        return None;
    }
    let host = request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    let lan_token = env::var("TURKIFY_LAN_TOKEN")
        .ok()
        .filter(|value| !value.is_empty());
    if lan_token.is_none() && !host_is_local(host) {
        return Some(text_rejection("Unknown host"));
    }
    if let Some(token) = lan_token {
        let paired =
            crate::settings_api::cookie(request, "turkify_lan").as_deref() == Some(token.as_str());
        let pairing = request.uri().path() == "/api/server/pair"
            && url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
                .any(|(key, value)| key == "token" && value == token);
        if !paired && !pairing {
            return Some(text_rejection("LAN pairing required"));
        }
    }
    let origin = request
        .headers()
        .get(http::header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if origin.is_some_and(|origin| {
        origin != format!("http://{host}") && origin != format!("https://{host}")
    }) {
        return Some(text_rejection("Same-origin request required"));
    }
    let safe = matches!(
        request.method(),
        &Method::GET | &Method::HEAD | &Method::OPTIONS
    );
    let referer = request
        .headers()
        .get(http::header::REFERER)
        .and_then(|value| value.to_str().ok());
    let referer_host = referer
        .and_then(|value| url::Url::parse(value).ok())
        .and_then(|url| {
            let host = url.host_str()?.to_string();
            Some(match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host,
            })
        });
    if !safe && origin.is_none() {
        let valid_referer = referer_host.as_deref() == Some(host);
        let fetch_site = request
            .headers()
            .get("sec-fetch-site")
            .and_then(|value| value.to_str().ok());
        if !valid_referer && fetch_site != Some("same-origin") && fetch_site != Some("same-site") {
            return Some(text_rejection("Same-origin request required"));
        }
    }
    if needs_same_origin_gate(request.uri().path()) {
        let fetch_site = request
            .headers()
            .get("sec-fetch-site")
            .and_then(|value| value.to_str().ok());
        if fetch_site == Some("cross-site") {
            return Some(text_rejection("Same-origin request required"));
        }
        if fetch_site.is_none() {
            if referer.is_some() {
                if referer_host.as_deref() != Some(host) {
                    return Some(text_rejection("Same-origin request required"));
                }
            } else {
                let api_client = request
                    .headers()
                    .get("x-turkify-client")
                    .and_then(|value| value.to_str().ok());
                if api_client != Some("1") {
                    return Some(text_rejection("Same-origin request required"));
                }
            }
        }
    }
    None
}

fn rust_routes_file_disabled(runtime: &Path) -> bool {
    std::fs::read_to_string(runtime.join("rust-routes"))
        .ok()
        .map(|value| value.trim().eq_ignore_ascii_case("off"))
        .unwrap_or(false)
}

pub fn rust_routes_enabled(runtime: &Path) -> bool {
    if env::var_os("TURKIFY_LAN_TOKEN")
        .map(|value| !value.is_empty())
        .unwrap_or(false)
    {
        return false;
    }
    match std::fs::read_to_string(runtime.join("rust-routes"))
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("off") => false,
        Some("on") => true,
        _ => DEFAULT_RUST_ROUTES_ENABLED,
    }
}

pub fn start_front_server(
    app: tauri::AppHandle,
    runtime: PathBuf,
    static_root: PathBuf,
    port: u16,
    mut shutdown: watch::Receiver<bool>,
    transfer: Arc<TransferState>,
    stop: Option<Arc<dyn Fn() + Send + Sync + 'static>>,
) -> io::Result<()> {
    let listener = tauri::async_runtime::block_on(async {
        TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await
    })?;
    if !static_root
        .join("app")
        .join("dist-desktop")
        .join("index.html")
        .is_file()
    {
        crate::desktop_log(
            &runtime,
            "Statik arayüz bulunamadı: app\\dist-desktop\\index.html yok; Next arayüzü kullanılacak.",
        );
    }
    let playback = Arc::new(PlaybackState::new());
    let download = Arc::new(DownloadShared::new(playback.coordinator.clone()));
    {
        let warm_app = app.clone();
        let warm_shared = download.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            crate::media_extract::warm_up(&warm_app, &warm_shared).await;
        });
    }
    app.state::<crate::ShellState>()
        .register_download(download.clone());
    let ui_data_dir = runtime.parent().unwrap_or(&runtime).to_path_buf();
    let ui = Arc::new(UiVault::new(&static_root.join("app"), &ui_data_dir));
    let state = Arc::new(ProxyState {
        app,
        runtime,
        install_root: static_root.clone(),
        ui,
        started: std::time::Instant::now(),
        settings: Arc::new(SettingsState::new(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        )),
        youtube: Arc::new(YoutubeState::new()),
        spotify: Arc::new(SpotifyState::new()),
        playback,
        download,
        media_save: Arc::new(MediaSaveState::new()),
        remix: Arc::new(RemixState::new()),
        transfer,
        share: Arc::new(ShareGateway::new()),
        stop,
    });
    tauri::async_runtime::spawn(async move {
        loop {
            let connection = tokio::select! {
                changed = shutdown.changed() => {
                    if changed.is_ok() && *shutdown.borrow() {
                        break;
                    }
                    continue;
                }
                connection = listener.accept() => connection,
            };
            let Ok((stream, _)) = connection else {
                continue;
            };
            let state = state.clone();
            tauri::async_runtime::spawn(async move {
                let service = service_fn(move |request| handle_request(request, state.clone()));
                if let Err(error) = server_http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .with_upgrades()
                    .await
                {
                    eprintln!("Rust ön sunucu bağlantı hatası: {error}");
                }
            });
        }
    });
    Ok(())
}

fn log_startup_response(
    state: &ProxyState,
    method: &Method,
    path: &str,
    started: std::time::Instant,
    response: &Response<ResponseBody>,
) {
    if state.started.elapsed() > std::time::Duration::from_secs(20)
        || (path != "/" && !path.starts_with("/api/"))
    {
        return;
    }
    crate::desktop_log(
        &state.runtime,
        &format!(
            "Açılış: {method} {path} -> {} ({} ms)",
            response.status(),
            started.elapsed().as_millis()
        ),
    );
}

async fn handle_request(
    request: Request<Incoming>,
    state: Arc<ProxyState>,
) -> Result<Response<ResponseBody>, std::convert::Infallible> {
    let request_started = std::time::Instant::now();
    let method = request.method().clone();
    let path = request.uri().path().to_string();
    if let Some(response) = request_guard(&request) {
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if request.method() == Method::GET && request.uri().path() == "/api/ui/status" {
        let response = ui_json_response(StatusCode::OK, state.ui.status());
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if request.method() == Method::POST && request.uri().path() == "/api/ui/unlock" {
        let body = request
            .into_body()
            .collect()
            .await
            .map(|body| body.to_bytes())
            .unwrap_or_default();
        let key = serde_json::from_slice::<serde_json::Value>(&body)
            .ok()
            .and_then(|value| {
                value
                    .get("keyBase64")
                    .and_then(|item| item.as_str())
                    .map(str::to_string)
            });
        let response = match key {
            Some(key) => match state.ui.unlock(&key) {
                Ok(()) => ui_json_response(StatusCode::OK, serde_json::json!({ "ok": true })),
                Err((status, message)) => ui_json_response(
                    StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                    serde_json::json!({ "error": message }),
                ),
            },
            None => ui_json_response(
                StatusCode::BAD_REQUEST,
                serde_json::json!({ "error": "Anahtar gerekli." }),
            ),
        };
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if matches!(request.method(), &Method::GET | &Method::HEAD)
        && !request.uri().path().starts_with("/api/")
    {
        if let Some(response) = state
            .ui
            .serve(request.uri().path(), request.method() == Method::HEAD)
        {
            log_startup_response(&state, &method, &path, request_started, &response);
            return Ok(response);
        }
        let response = not_found();
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    let youtube_route = matches!(
        (request.method(), request.uri().path()),
        (&Method::GET, "/api/search")
            | (&Method::GET, "/api/suggest")
            | (&Method::GET, "/api/youtube/link")
            | (&Method::GET, "/api/youtube/trending")
            | (&Method::POST, "/api/youtube/playlist")
            | (&Method::POST, "/api/youtube/verify")
    );
    if youtube_route && rust_routes_enabled(&state.runtime) {
        let response =
            handle_youtube_request(request, &state.youtube, &state.spotify, &state.install_root)
                .await
                .expect("YouTube route was matched before dispatch");
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    let instagram_route = matches!(
        (request.method(), request.uri().path()),
        (&Method::GET, "/api/instagram/link") | (&Method::GET, "/api/instagram/cover")
    );
    if instagram_route && rust_routes_enabled(&state.runtime) {
        let root = state.runtime.parent().unwrap_or(&state.runtime);
        let response = handle_instagram_request(request, &state.app, &state.download, root)
            .await
            .expect("Instagram route was matched before dispatch");
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    let spotify_route = matches!(
        (request.method(), request.uri().path()),
        (&Method::GET, "/api/spotify/similar") | (&Method::POST, "/api/spotify/playlist")
    );
    if spotify_route && rust_routes_enabled(&state.runtime) {
        let response = handle_spotify_request(request, &state.spotify, &state.install_root)
            .await
            .expect("Spotify route was matched before dispatch");
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if matches!((request.method(), request.uri().path()), (&Method::POST, "/api/wrapped/audio-twin"))
        && rust_routes_enabled(&state.runtime)
    {
        let response = crate::wrapped_twin_api::handle_audio_twin(request, &state.spotify).await;
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    let download_route = matches!(
        request.uri().path(),
        "/api/download" | "/api/download/cancel" | "/api/codec-migration"
    ) && matches!(request.method(), &Method::GET | &Method::POST);
    if download_route && rust_routes_enabled(&state.runtime) {
        let root = state
            .runtime
            .parent()
            .unwrap_or(&state.runtime)
            .to_path_buf();
        let response = if request.uri().path() == "/api/codec-migration" {
            handle_codec_migration_request(request, &state.app, &state.download, &root).await
        } else {
            handle_download_request(request, &state.app, &state.download, &root).await
        }
        .expect("download route was matched before dispatch");
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    let playback_route = request.method() == Method::GET
        && matches!(
            request.uri().path(),
            "/api/format" | "/api/stream" | "/api/stream/resolve"
        );
    if playback_route && rust_routes_enabled(&state.runtime) {
        let root = state
            .runtime
            .parent()
            .unwrap_or(&state.runtime)
            .to_path_buf();
        let response = handle_playback_request(&request, &state.app, &state.playback, &root)
            .await
            .expect("playback route was matched before dispatch");
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    let final_route = matches!(
        request.uri().path(),
        "/api/media/save" | "/api/remix/save" | "/api/transfer" | "/api/transfer-export"
    ) && matches!(
        request.method(),
        &Method::GET | &Method::POST | &Method::DELETE
    );
    if final_route && rust_routes_enabled(&state.runtime) {
        let root = state
            .runtime
            .parent()
            .unwrap_or(&state.runtime)
            .to_path_buf();
        let response = match request.uri().path() {
            "/api/media/save" => {
                handle_media_save_request(request, &state.app, &state.media_save, &root).await
            }
            "/api/remix/save" => {
                handle_remix_save_request(request, &state.app, &state.download, &state.remix, &root)
                    .await
            }
            "/api/transfer" => {
                handle_transfer_request(request, &state.app, &state.transfer, &root).await
            }
            _ => handle_transfer_export_request(request, &state.app, &root).await,
        }
        .expect("final API route was matched before dispatch");
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if matches!(request.method(), &Method::GET | &Method::POST)
        && request.uri().path() == "/api/lan-server"
        && rust_routes_enabled(&state.runtime)
    {
        let root = state
            .runtime
            .parent()
            .unwrap_or(&state.runtime)
            .to_path_buf();
        let response =
            handle_lan_server(request, &root, state.settings.clone(), state.share.clone()).await;
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if request.method() == Method::POST
        && request.uri().path() == "/api/server/stop"
        && rust_routes_enabled(&state.runtime)
    {
        let response = server_stop(&request);
        if response.status() == StatusCode::OK {
            if let Some(stop) = &state.stop {
                let stop = stop.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    stop();
                });
            }
        }
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if request.method() == Method::POST
        && request.uri().path() == "/api/data/delete"
        && rust_routes_enabled(&state.runtime)
    {
        let root = state
            .runtime
            .parent()
            .unwrap_or(&state.runtime)
            .to_path_buf();
        let response =
            crate::settings_api::handle_data_delete(request, &root, &state.app, &state.download)
                .await;
        if response.status() == StatusCode::OK {
            if let Some(stop) = &state.stop {
                let stop = stop.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    stop();
                });
            }
        }
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if matches!(request.method(), &Method::GET | &Method::POST)
        && request.uri().path().starts_with("/api/update/")
        && rust_routes_enabled(&state.runtime)
    {
        let response = crate::update_api::handle_update_request(request, &state.app).await;
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    let settings_route = matches!(
        (request.method(), request.uri().path()),
        (&Method::GET, "/api/server")
            | (&Method::GET, "/api/server/pair")
            | (&Method::PUT, "/api/app-handoff")
            | (&Method::GET, "/api/download-dir")
            | (&Method::PUT, "/api/download-dir")
            | (&Method::GET, "/api/devices")
            | (&Method::PUT, "/api/devices")
            | (&Method::GET, "/api/device-keys")
            | (&Method::PUT, "/api/device-keys")
    );
    let pair_in_lan = request.method() == Method::GET
        && request.uri().path() == "/api/server/pair"
        && !rust_routes_file_disabled(&state.runtime);
    if (settings_route && rust_routes_enabled(&state.runtime)) || pair_in_lan {
        let root = state
            .runtime
            .parent()
            .unwrap_or(&state.runtime)
            .to_path_buf();
        let response = handle_settings_request(request, &root, &state.settings)
            .await
            .expect("settings route was matched before dispatch");
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if request.method() == Method::GET
        && request.uri().path() == "/api/media/list"
        && rust_routes_enabled(&state.runtime)
    {
        let root = state
            .runtime
            .parent()
            .unwrap_or(&state.runtime)
            .to_path_buf();
        if let Ok(response) =
            tauri::async_runtime::spawn_blocking(move || handle_media_list(&root)).await
        {
            if response.status() != StatusCode::NOT_IMPLEMENTED {
                log_startup_response(&state, &method, &path, request_started, &response);
                return Ok(response);
            }
        }
    }
    if request.method() == Method::POST
        && request.uri().path() == "/api/media/delete"
        && rust_routes_enabled(&state.runtime)
    {
        let response =
            handle_media_delete(request, state.runtime.parent().unwrap_or(&state.runtime)).await;
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if request.method() == Method::PUT
        && request.uri().path() == "/api/library"
        && rust_routes_enabled(&state.runtime)
    {
        let response =
            handle_library_put(request, state.runtime.parent().unwrap_or(&state.runtime)).await;
        log_startup_response(&state, &method, &path, request_started, &response);
        return Ok(response);
    }
    if request.method() == Method::GET
        && request.uri().path() == "/api/library"
        && rust_routes_enabled(&state.runtime)
    {
        if let Some(response) =
            handle_library_request(state.runtime.parent().unwrap_or(&state.runtime))
        {
            log_startup_response(&state, &method, &path, request_started, &response);
            return Ok(response);
        }
    }
    if matches!(request.method(), &Method::GET | &Method::HEAD)
        && request.uri().path() == "/api/media"
        && rust_routes_enabled(&state.runtime)
    {
        if let Some(response) =
            handle_media_request(&request, state.runtime.parent().unwrap_or(&state.runtime)).await
        {
            log_startup_response(&state, &method, &path, request_started, &response);
            return Ok(response);
        }
    }
    let response = if path.starts_with("/api/") && known_api_path(&path) {
        method_not_allowed()
    } else {
        not_found()
    };
    log_startup_response(&state, &method, &path, request_started, &response);
    Ok(response)
}

const KNOWN_API_PATHS: &[&str] = &[
    "/api/stream",
    "/api/format",
    "/api/search",
    "/api/suggest",
    "/api/youtube",
    "/api/instagram",
    "/api/spotify",
    "/api/download",
    "/api/codec-migration",
    "/api/data/delete",
    "/api/media",
    "/api/library",
    "/api/devices",
    "/api/lan-server",
    "/api/device-keys",
    "/api/download-dir",
    "/api/transfer",
    "/api/transfer-export",
    "/api/server",
    "/api/wrapped",
    "/api/app-handoff",
];

pub(crate) fn known_api_path(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    KNOWN_API_PATHS
        .iter()
        .any(|base| path == *base || path.starts_with(&format!("{base}/")))
}

fn json_rejection(status: StatusCode, text: &'static str) -> Response<ResponseBody> {
    let body =
        serde_json::to_string(&serde_json::json!({ "error": text })).expect("rejection JSON");
    let mut response = Response::new(
        Full::new(Bytes::from(body))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/json"),
    );
    response
}

fn not_found() -> Response<ResponseBody> {
    json_rejection(StatusCode::NOT_FOUND, "Bulunamadı.")
}

fn method_not_allowed() -> Response<ResponseBody> {
    json_rejection(StatusCode::METHOD_NOT_ALLOWED, "Bu yöntem desteklenmiyor.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_gate_accepts_only_loopback_names() {
        assert!(host_is_local("localhost:3410"));
        assert!(host_is_local("127.0.0.1:3410"));
        assert!(host_is_local("app.localhost:3410"));
        assert!(host_is_local("[::1]:3410"));
        assert!(!host_is_local("evil.example"));
        assert!(!host_is_local("127.evil.example:3410"));
        assert!(!host_is_local(""));
    }

    #[test]
    fn unknown_api_is_404_and_known_path_is_405() {
        assert!(known_api_path("/api/media"));
        assert!(known_api_path("/api/media/list"));
        assert!(known_api_path("/api/transfer-export"));
        assert!(!known_api_path("/api/not-found"));
        assert!(!known_api_path("/"));

        assert_eq!(not_found().status(), StatusCode::NOT_FOUND);
        assert_eq!(
            method_not_allowed().status(),
            StatusCode::METHOD_NOT_ALLOWED
        );
    }

    #[test]
    fn media_bytes_are_in_the_same_origin_gate() {
        assert!(needs_same_origin_gate("/api/media"));
        assert!(needs_same_origin_gate("/api/media/list"));
        assert!(!needs_same_origin_gate("/api/server/pair"));
    }

    #[test]
    fn route_flag_can_be_disabled() {
        let root = env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("route-flag-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("rust-routes"), "off").unwrap();
        assert!(!rust_routes_enabled(&root));
        std::fs::remove_dir_all(root).unwrap();
    }
}
