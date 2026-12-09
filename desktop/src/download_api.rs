use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, LengthLimitError, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Request, Response, StatusCode};
use serde_json::{json, Map, Value};
use tauri::AppHandle;
use tokio::sync::{watch, Mutex as AsyncMutex, Notify};

use crate::download_coordinator::DownloadCoordinator;
use crate::download_support::*;
use crate::media::{BodyError, ResponseBody};
use crate::playback_api::{
    is_age_restricted, is_sign_in_required, matches_audio_format, parse_audio_format, AudioFormat,
};
use crate::process_api::CommandResult;
use crate::remote_error::now_ms;
use crate::settings_api::cookie;
use crate::track_meta::{read_track_meta, read_track_meta_raw, write_track_meta};

const RATE_ERROR: &str = "YouTube geçici olarak doğrulama istiyor; yeni indirme denenmedi.";

#[derive(Clone)]
struct ProgressEntry {
    percent: u64,
    phase: &'static str,
    updated_at: u64,
}

struct Waiting {
    id: u64,
    codec: bool,
}

struct QueueState {
    active: bool,
    pending: VecDeque<Waiting>,
    last_finished: Option<u64>,
    paused_until: u64,
    next_id: u64,
}

pub struct ServerDownloadQueue {
    state: Mutex<QueueState>,
    notify: Notify,
}

pub struct QueuePermit {
    queue: Arc<ServerDownloadQueue>,
}

impl Drop for QueuePermit {
    fn drop(&mut self) {
        self.queue.release();
    }
}

impl ServerDownloadQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(QueueState {
                active: false,
                pending: VecDeque::new(),
                last_finished: None,
                paused_until: 0,
                next_id: 0,
            }),
            notify: Notify::new(),
        }
    }

    pub async fn acquire(
        self: &Arc<Self>,
        codec: bool,
        cancel: watch::Receiver<bool>,
    ) -> Result<QueuePermit, ()> {
        self.acquire_for(codec, false, cancel).await
    }

    pub async fn acquire_for(
        self: &Arc<Self>,
        codec: bool,
        from_cache: bool,
        mut cancel: watch::Receiver<bool>,
    ) -> Result<QueuePermit, ()> {
        let gap_ms: u64 = if from_cache { 0 } else { 5_000 };
        let id = {
            let mut state = self.state.lock().unwrap();
            state.next_id += 1;
            let id = state.next_id;
            state.pending.push_back(Waiting { id, codec });
            id
        };
        loop {
            // Register the waiter before reading queue state. `notify_waiters`
            // does not leave a permit behind, so a release between the state
            // check and this point used to sleep forever.
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if *cancel.borrow() {
                self.state
                    .lock()
                    .unwrap()
                    .pending
                    .retain(|entry| entry.id != id);
                self.notify.notify_waiters();
                return Err(());
            }
            let action = {
                let mut state = self.state.lock().unwrap();
                let now = now_ms();
                let selected = state
                    .pending
                    .iter()
                    .position(|entry| entry.codec)
                    .unwrap_or(0);
                let chosen = state.pending.get(selected).map(|entry| entry.id);
                if !state.active
                    && state.paused_until <= now
                    && chosen == Some(id)
                    && state
                        .last_finished
                        .map(|last| now.saturating_sub(last) >= gap_ms)
                        .unwrap_or(true)
                {
                    state.pending.remove(selected);
                    state.active = true;
                    return Ok(QueuePermit {
                        queue: self.clone(),
                    });
                }
                if state.paused_until > now {
                    Some(state.paused_until - now)
                } else if let Some(last) = state.last_finished {
                    let remaining = gap_ms.saturating_sub(now.saturating_sub(last));
                    (remaining > 0).then_some(remaining)
                } else {
                    None
                }
            };
            tokio::select! {
                _ = &mut notified => {}
                _ = async { if let Some(wait) = action { tokio::time::sleep(Duration::from_millis(wait)).await } else { std::future::pending().await } } => {}
                _ = cancel.changed() => {}
            }
        }
    }

    fn release(&self) {
        let mut state = self.state.lock().unwrap();
        state.active = false;
        state.last_finished = Some(now_ms());
        drop(state);
        self.notify.notify_waiters();
    }

    pub fn pause_for(&self, milliseconds: u64) {
        self.state.lock().unwrap().paused_until = now_ms() + milliseconds;
        self.notify.notify_waiters();
    }
}

pub struct DownloadShared {
    pub coordinator: Arc<DownloadCoordinator>,
    pub(crate) queue: Arc<ServerDownloadQueue>,
    progress: Arc<Mutex<HashMap<String, ProgressEntry>>>,
    kills: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    active: Arc<Mutex<HashSet<String>>>,
    pub codec_runs: Arc<Mutex<HashSet<String>>>,
    spotify_cache: AsyncMutex<HashMap<String, (String, u64)>>,
    pub(crate) python_cache: AsyncMutex<Option<String>>,
    pub client: reqwest::Client,
}

impl DownloadShared {
    pub fn new(coordinator: Arc<DownloadCoordinator>) -> Self {
        Self {
            coordinator,
            queue: Arc::new(ServerDownloadQueue::new()),
            progress: Arc::new(Mutex::new(HashMap::new())),
            kills: Arc::new(Mutex::new(HashMap::new())),
            active: Arc::new(Mutex::new(HashSet::new())),
            codec_runs: Arc::new(Mutex::new(HashSet::new())),
            spotify_cache: AsyncMutex::new(HashMap::new()),
            python_cache: AsyncMutex::new(None),
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("download client"),
        }
    }
    pub fn stop_all(&self) {
        for kill in self.kills.lock().unwrap().values() {
            let _ = kill.send(true);
        }
        self.coordinator.workers.stop_all();
    }
}

struct JobGuard {
    shared: Arc<DownloadShared>,
    progress_id: String,
    lock_key: Option<String>,
    cancel: watch::Sender<bool>,
    workdir: Option<PathBuf>,
}

impl JobGuard {
    fn new(shared: Arc<DownloadShared>, lock_key: Option<String>) -> Self {
        let (cancel, _) = watch::channel(false);
        Self {
            shared,
            progress_id: String::new(),
            lock_key,
            cancel,
            workdir: None,
        }
    }
}

impl Drop for JobGuard {
    fn drop(&mut self) {
        let _ = self.cancel.send(true);
        if let Some(key) = &self.lock_key {
            self.shared.active.lock().unwrap().remove(key);
        }
        if !self.progress_id.is_empty() {
            self.shared.kills.lock().unwrap().remove(&self.progress_id);
            self.shared
                .progress
                .lock()
                .unwrap()
                .remove(&self.progress_id);
        }
        if let Some(workdir) = &self.workdir {
            remove_dir_with_retry(workdir);
        }
    }
}

/// Waits until the job's cancel channel fires. A closed channel means the job
/// guard is gone; keep the future pending so it can never be mistaken for a
/// cancellation signal.
async fn wait_for_cancel(cancel: &mut watch::Receiver<bool>) {
    loop {
        if *cancel.borrow() {
            return;
        }
        if cancel.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

pub(crate) fn response(status: StatusCode, value: Value) -> Response<ResponseBody> {
    let bytes = Bytes::from(serde_json::to_vec(&value).unwrap());
    let stream =
        futures_util::stream::once(
            async move { Ok::<Frame<Bytes>, BodyError>(Frame::data(bytes)) },
        );
    let mut response = Response::new(StreamBody::new(stream).boxed_unsync());
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/json"),
    );
    response
}

pub(crate) fn error(status: StatusCode, message: &str) -> Response<ResponseBody> {
    response(status, json!({"error": message}))
}

const MAX_JSON_BODY_BYTES: usize = 1024 * 1024;

/// Reads a JSON body with a hard size cap; an oversized request is rejected
/// with 413 instead of being buffered whole first.
pub(crate) async fn read_json_body<B>(body: B) -> Result<Value, Response<ResponseBody>>
where
    B: http_body::Body<Data = Bytes> + Unpin,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let bytes = match Limited::new(body, MAX_JSON_BODY_BYTES).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(err) => {
            if err.downcast_ref::<LengthLimitError>().is_some() {
                return Err(error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "Istek govdesi cok buyuk.",
                ));
            }
            return Err(error(StatusCode::BAD_REQUEST, "Gecersiz istek govdesi."));
        }
    };
    serde_json::from_slice::<Value>(&bytes)
        .map_err(|_| error(StatusCode::BAD_REQUEST, "Gecersiz istek govdesi."))
}

pub(crate) fn host_only_rejection(request: &Request<Incoming>) -> Option<Response<ResponseBody>> {
    if std::env::var("TURKIFY_LAN_TOKEN")
        .unwrap_or_default()
        .is_empty()
    {
        return None;
    }
    let token = std::env::var("TURKIFY_HOST_TOKEN").unwrap_or_default();
    if !token.is_empty() && cookie(request, "turkify_host").as_deref() == Some(token.as_str()) {
        return None;
    }
    Some(response(
        StatusCode::FORBIDDEN,
        json!({"error":"Bu islem yalnizca bu bilgisayardan yapilabilir.","code":"HOST_ONLY","accessMode":"lan"}),
    ))
}

pub async fn handle_download_request(
    request: Request<Incoming>,
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    match (request.method().clone(), request.uri().path()) {
        (hyper::Method::GET, "/api/download") => Some(progress_get(&request, shared)),
        (hyper::Method::POST, "/api/download") => {
            Some(download_post(request, app, shared, root).await)
        }
        (hyper::Method::POST, "/api/download/cancel") => Some(cancel_post(request, shared).await),
        _ => None,
    }
}

fn progress_get(
    request: &Request<Incoming>,
    shared: &Arc<DownloadShared>,
) -> Response<ResponseBody> {
    if let Some(rejection) = host_only_rejection(request) {
        return rejection;
    }
    let id = request
        .uri()
        .query()
        .unwrap_or_default()
        .split('&')
        .find_map(|part| part.strip_prefix("id="))
        .unwrap_or_default();
    let id = url::form_urlencoded::parse(id.as_bytes())
        .next()
        .map(|(key, _)| key.into_owned())
        .unwrap_or_else(|| id.to_string());
    let entry = shared.progress.lock().unwrap().get(&id).cloned();
    let body = entry.map(|entry| json!({"percent":entry.percent,"phase":entry.phase,"updatedAt":entry.updated_at})).unwrap_or_else(|| json!({"percent":0}));
    let mut result = response(StatusCode::OK, body);
    result.headers_mut().insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    result
}

async fn cancel_post(
    request: Request<Incoming>,
    shared: &Arc<DownloadShared>,
) -> Response<ResponseBody> {
    if let Some(rejection) = host_only_rejection(&request) {
        return rejection;
    }
    let body = match read_json_body(request.into_body()).await {
        Ok(body) => body,
        Err(rejection) => return rejection,
    };
    let Some(record) = body.as_object() else {
        return error(StatusCode::BAD_REQUEST, "Geçersiz istek gövdesi.");
    };
    let raw = record
        .get("progressIds")
        .or_else(|| record.get("progressId"));
    let owned_ids;
    let ids = if let Some(array) = raw.and_then(Value::as_array) {
        array
    } else if let Some(id) = raw.and_then(Value::as_str) {
        owned_ids = vec![Value::String(id.to_string())];
        &owned_ids
    } else {
        return error(StatusCode::BAD_REQUEST, "Geçersiz istek gövdesi.");
    };
    let ids = ids
        .iter()
        .filter_map(Value::as_str)
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 80
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return error(StatusCode::BAD_REQUEST, "Geçersiz istek gövdesi.");
    }
    let mut cancelled = 0;
    for id in ids {
        if let Some(kill) = shared.kills.lock().unwrap().remove(id) {
            if kill.send(true).is_ok() {
                cancelled += 1;
            }
        }
    }
    response(StatusCode::OK, json!({"cancelled":cancelled}))
}

fn phase(shared: &Arc<DownloadShared>, id: &str, phase: &'static str) {
    if id.is_empty() {
        return;
    }
    let mut progress = shared.progress.lock().unwrap();
    let percent = progress.get(id).map(|entry| entry.percent).unwrap_or(0);
    progress.insert(
        id.to_string(),
        ProgressEntry {
            percent,
            phase,
            updated_at: now_ms(),
        },
    );
}

fn on_progress(shared: &Arc<DownloadShared>, id: &str, percent: u64) {
    if id.is_empty() {
        return;
    }
    let mut progress = shared.progress.lock().unwrap();
    let previous = progress.get(id).map(|entry| entry.percent).unwrap_or(0);
    progress.insert(
        id.to_string(),
        ProgressEntry {
            percent: previous.max(percent.min(99)),
            phase: "downloading",
            updated_at: now_ms(),
        },
    );
}

async fn download_post(
    request: Request<Incoming>,
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    root: &Path,
) -> Response<ResponseBody> {
    if let Some(rejection) = host_only_rejection(&request) {
        return rejection;
    }
    let body = match read_json_body(request.into_body()).await {
        Ok(body) => body,
        Err(rejection) => return rejection,
    };
    let empty = Map::new();
    let record = body.as_object().unwrap_or(&empty);
    let progress_id = record
        .get("progressId")
        .and_then(Value::as_str)
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 80
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        .unwrap_or_default()
        .to_string();
    shared
        .progress
        .lock()
        .unwrap()
        .retain(|_, entry| now_ms().saturating_sub(entry.updated_at) <= 300_000);
    let Ok(format) = parse_audio_format(
        record
            .get("format")
            .and_then(Value::as_str)
            .map(str::to_string),
    ) else {
        return error(StatusCode::BAD_REQUEST, "Geçersiz ses formatı.");
    };
    let source = record
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let video_mode = record.get("mode").and_then(Value::as_str) == Some("video");
    let quality = record
        .get("quality")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    let video_height = if video_mode {
        quality.parse::<u32>().unwrap_or(0)
    } else {
        0
    };
    if video_mode && ![144, 360, 480, 720, 1080].contains(&video_height) {
        return error(StatusCode::BAD_REQUEST, "Geçersiz video kalitesi.");
    }
    let podcast = record.get("podcast").and_then(Value::as_bool) == Some(true);
    let text = |key: &str| {
        record
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let video_id = text("videoId");
    let instagram_url = text("instagramUrl");
    let spotify_id = text("spotifyId");
    let spotify_url = text("spotifyUrl");
    let query = text("query");
    let title = text("title");
    let artist = text("artist");
    let album = text("album");
    let cover = text("cover");
    let expected_duration = record
        .get("duration")
        .and_then(|value| {
            value
                .as_f64()
                .or_else(|| value.as_str().and_then(|text| text.parse::<f64>().ok()))
        })
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value.round() as u64)
        .unwrap_or(0);
    let codec_priority = record.get("priority").and_then(Value::as_str) == Some("codec");
    let mut url = None;
    let mut use_yt_dlp = false;
    let mut external_id = None;
    if source == "instagram" && !instagram_url.is_empty() {
        let Some(link) = crate::instagram::parse_instagram_url(&instagram_url) else {
            return error(StatusCode::BAD_REQUEST, "Geçersiz Instagram bağlantısı.");
        };
        external_id = Some(format!("instagram-{}", link.shortcode));
        url = Some(link.canonical_url);
        use_yt_dlp = true;
    } else if source == "instagram" {
        // An Instagram row without its link cannot be turned into a YouTube
        // search: that would silently download something else.
        return error(StatusCode::BAD_REQUEST, "Geçersiz Instagram bağlantısı.");
    } else if source == "youtube" && !video_id.is_empty() {
        if !regex::Regex::new(r"^[A-Za-z0-9_-]{6,20}$")
            .unwrap()
            .is_match(&video_id)
        {
            return error(StatusCode::BAD_REQUEST, "Gecersiz YouTube video kimligi.");
        }
        url = Some(format!("https://www.youtube.com/watch?v={video_id}"));
        use_yt_dlp = true;
        external_id = Some(format!("youtube-{video_id}"));
    } else if source == "spotify" && (!spotify_id.is_empty() || !spotify_url.is_empty()) {
        let track = regex::Regex::new(r"(?:track[/:])([A-Za-z0-9]{10,30})(?:[/?&#]|$)")
            .unwrap()
            .captures(&spotify_url)
            .and_then(|captures| captures.get(1).map(|value| value.as_str().to_string()));
        let clean = track.unwrap_or_else(|| {
            spotify_id
                .strip_prefix("spotify-")
                .unwrap_or(&spotify_id)
                .to_string()
        });
        if !regex::Regex::new(r"^[A-Za-z0-9]{10,30}$")
            .unwrap()
            .is_match(&clean)
        {
            return error(StatusCode::BAD_REQUEST, "Gecersiz Spotify kimligi.");
        }
        url = Some(format!("https://open.spotify.com/track/{clean}"));
        external_id = Some(format!("spotify-{clean}"));
    } else if !query.is_empty() {
        if !(2..=200).contains(&query.encode_utf16().count()) {
            return error(StatusCode::BAD_REQUEST, "Sorgu cok kisa veya cok uzun.");
        }
        url = Some(format!(
            "ytsearch1:{}",
            query.replace(':', " ").trim().to_string()
        ));
        use_yt_dlp = true;
    } else if !title.is_empty() {
        if title.encode_utf16().count() > 200 {
            return error(StatusCode::BAD_REQUEST, "Parca adi cok uzun.");
        }
        let search = [title.as_str(), artist.as_str()]
            .into_iter()
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if search.encode_utf16().count() < 2 {
            return error(StatusCode::BAD_REQUEST, "Indirilecek parca bilgisi eksik.");
        }
        url = Some(format!(
            "ytsearch1:{}",
            search.replace(':', " ").trim().to_string()
        ));
        use_yt_dlp = true;
    }
    let Some(url) = url else {
        return error(StatusCode::BAD_REQUEST, "Indirilecek kaynak belirtilmedi.");
    };
    let lock_key = external_id
        .clone()
        .or_else(|| Some(format!("url:{source}:{}", url.trim().to_lowercase())));
    if let Some(key) = &lock_key {
        if !shared.active.lock().unwrap().insert(key.clone()) {
            return error(
                StatusCode::CONFLICT,
                "Bu parça şu anda indiriliyor, bitmesini bekle.",
            );
        }
    }
    let mut guard = JobGuard::new(shared.clone(), lock_key);
    if let Some(external) = &external_id {
        let meta = read_track_meta(&crate::media::musics_dir(root));
        let dupes = meta
            .iter()
            .filter(|(_, entry)| {
                entry.get("externalId").and_then(Value::as_str) == Some(external.as_str())
            })
            .map(|(name, _)| name.clone())
            .collect::<Vec<_>>();
        let mut live_dupe = None;
        for name in &dupes {
            if crate::media::musics_dir(root).join(name).is_file() {
                live_dupe = Some(name.clone());
                break;
            }
        }
        if let Some(name) = live_dupe {
            let library_id = meta
                .get(&name)
                .and_then(|entry| entry.get("libraryId"))
                .and_then(Value::as_str);
            return response(
                StatusCode::CONFLICT,
                json!({
                    "error": format!("Bu parça zaten kütüphanede ({name})."),
                    "code": "ALREADY_IN_LIBRARY",
                    "name": name,
                    "fileName": name,
                    "libraryId": library_id,
                }),
            );
        }
        for name in dupes {
            crate::track_meta::remove_track_meta_entry(&crate::media::musics_dir(root), &name);
        }
    }
    if shared.coordinator.download_pause_remaining() > 0 {
        return response(
            StatusCode::TOO_MANY_REQUESTS,
            json!({"code":YOUTUBE_RATE_LIMITED,"error":RATE_ERROR}),
        );
    }
    on_progress(shared, &progress_id, 0);
    guard.progress_id = progress_id.clone();
    if !progress_id.is_empty() {
        shared
            .kills
            .lock()
            .unwrap()
            .insert(progress_id.clone(), guard.cancel.clone());
    }
    let from_cache = crate::playback_api::cache_key_for(&url)
        .and_then(|key| shared.coordinator.media.get(&key))
        .is_some();
    let permit = match shared
        .queue
        .acquire_for(codec_priority, from_cache, guard.cancel.subscribe())
        .await
    {
        Ok(permit) => permit,
        Err(()) => return error(StatusCode::from_u16(499).unwrap(), "İndirme iptal edildi."),
    };
    let _permit = permit;
    let workdir = std::env::temp_dir().join(format!(
        "turkify-{}-{}",
        now_ms(),
        uuid::Uuid::new_v4().as_u128() % 100_000
    ));
    guard.workdir = Some(workdir.clone());
    let decoded_title = decode_html_entities(&title);
    let decoded_artist = decode_html_entities(&artist);
    let decoded_album = decode_html_entities(&album);
    let display_base = sanitize_download_file_name(
        &{
            // An Instagram row may arrive without a title; its shortcode is
            // still a better file name than the generic fallback.
            let first = if !decoded_title.is_empty() {
                decoded_title.clone()
            } else if !query.is_empty() {
                query.clone()
            } else if !spotify_id.is_empty() {
                spotify_id.clone()
            } else if !video_id.is_empty() {
                video_id.clone()
            } else {
                external_id
                    .as_deref()
                    .and_then(|id| id.strip_prefix("instagram-"))
                    .unwrap_or_default()
                    .to_string()
            };
            let joined = [first, decoded_artist.clone()]
                .into_iter()
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>()
                .join(" - ");
            if joined.is_empty() {
                "parca".into()
            } else {
                joined
            }
        },
        80,
    );
    let started = now_ms();
    let result = perform_download(
        app,
        shared,
        root,
        &guard,
        DownloadInput {
            url,
            use_yt_dlp,
            source: source.to_string(),
            external_id,
            video_mode,
            video_height,
            podcast,
            format,
            title,
            artist,
            album,
            cover,
            decoded_title,
            decoded_artist,
            decoded_album,
            expected_duration,
            progress_id,
            display_base,
            workdir,
        },
    )
    .await;
    crate::playback_api::timing_log(
        root,
        &format!("download total_ms={}", now_ms().saturating_sub(started)),
    );
    result
}

struct DownloadInput {
    url: String,
    use_yt_dlp: bool,
    source: String,
    external_id: Option<String>,
    video_mode: bool,
    video_height: u32,
    podcast: bool,
    format: AudioFormat,
    title: String,
    artist: String,
    album: String,
    cover: String,
    decoded_title: String,
    decoded_artist: String,
    decoded_album: String,
    expected_duration: u64,
    progress_id: String,
    display_base: String,
    workdir: PathBuf,
}

async fn perform_download(
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    root: &Path,
    guard: &JobGuard,
    input: DownloadInput,
) -> Response<ResponseBody> {
    if fs::create_dir_all(&input.workdir).is_err() {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Gecici klasor olusturulamadi.",
        );
    }
    let abort = || error(StatusCode::from_u16(499).unwrap(), "İndirme iptal edildi.");
    let mut download_url = input.url.clone();
    if !input.use_yt_dlp {
        phase(shared, &input.progress_id, "matching");
        let resolved = resolve_spotify_media_url(
            app,
            &shared.coordinator,
            root,
            &shared.spotify_cache,
            &shared.python_cache,
            &input.url,
            &input.decoded_title,
            &input.decoded_artist,
            input.expected_duration,
            Some(guard.cancel.subscribe()),
        )
        .await;
        if *guard.cancel.borrow() {
            return abort();
        }
        let Some(resolved) = resolved else {
            return error(StatusCode::BAD_GATEWAY, "Eşleşen ses bulunamadı.");
        };
        download_url = resolved;
        phase(shared, &input.progress_id, "downloading");
    }
    let primary = input
        .video_mode
        .then(|| video_selector(input.video_height, input.format));
    let alternate = input.video_mode.then(|| {
        video_selector(
            input.video_height,
            if input.format == AudioFormat::Opus {
                AudioFormat::Aac
            } else {
                AudioFormat::Opus
            },
        )
    });
    let cover_task = (!input.cover.is_empty()).then(|| {
        let client = shared.client.clone();
        let cover = input.cover.clone();
        tauri::async_runtime::spawn(async move { fetch_cover_asset(&client, &cover).await })
    });
    let mut result = run_yt_dlp(
        app,
        shared,
        root,
        guard,
        &input,
        &download_url,
        false,
        primary.as_ref(),
    )
    .await;
    // Instagram has no YouTube road: not the embedded player, not an age-gated
    // re-upload, not a search. Its extractor's own answer is the honest one.
    let is_instagram = input.source == "instagram";
    if !is_instagram
        && result.code != Some(0)
        && !result.aborted
        && is_sign_in_required(&format!("{}\n{}", result.stdout, result.stderr))
    {
        result = run_yt_dlp(
            app,
            shared,
            root,
            guard,
            &input,
            &download_url,
            true,
            primary.as_ref(),
        )
        .await;
    }
    if !is_instagram
        && result.code != Some(0)
        && !result.aborted
        && is_age_restricted(&format!("{}\n{}", result.stdout, result.stderr))
    {
        let search = [input.title.as_str(), input.artist.as_str()]
            .into_iter()
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let search = if search.trim().is_empty() {
            input.url.clone()
        } else {
            search
        };
        let cleaned = search.trim().chars().take(200).collect::<String>();
        if cleaned.encode_utf16().count() >= 2 {
            let found = crate::media_extract::search_flat(
                app,
                &shared.coordinator,
                &shared.python_cache,
                root,
                &cleaned,
                5,
                Some(guard.cancel.subscribe()),
            )
            .await;
            if let Ok(candidates) = found {
                let duration = (input.expected_duration > 0).then_some(input.expected_duration);
                if let Some(best) =
                    crate::playback_api::pick_best_candidate(&candidates, duration, &cleaned)
                {
                    let target = format!("https://www.youtube.com/watch?v={}", best.id);
                    result = run_yt_dlp(
                        app,
                        shared,
                        root,
                        guard,
                        &input,
                        &target,
                        false,
                        primary.as_ref(),
                    )
                    .await;
                }
            }
        }
    }
    if result.code != Some(0)
        && !result.aborted
        && !input.video_mode
        && input.format == AudioFormat::Opus
        && regex::Regex::new(r"(?i)requested format is not available")
            .unwrap()
            .is_match(&format!("{}\n{}", result.stdout, result.stderr))
    {
        return response(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({"code":"OPUS_UNAVAILABLE","error":"Bu parçada Opus ses akışı yok."}),
        );
    }
    if input.video_mode
        && result.code != Some(0)
        && !result.aborted
        && !result.timed_out
        && find_first_media(&input.workdir, true).is_none()
    {
        result = run_yt_dlp(
            app,
            shared,
            root,
            guard,
            &input,
            &download_url,
            false,
            alternate.as_ref(),
        )
        .await;
    }
    if !is_instagram
        && result.code != Some(0)
        && !result.aborted
        && youtube_enforcement_signal(&format!("{}\n{}", result.stdout, result.stderr))
    {
        shared.queue.pause_for(60_000);
        shared
            .coordinator
            .note_youtube_failure(&format!("{}\n{}", result.stdout, result.stderr));
        return response(
            StatusCode::TOO_MANY_REQUESTS,
            json!({"code":YOUTUBE_RATE_LIMITED,"error":RATE_ERROR}),
        );
    }
    if is_instagram
        && result.code != Some(0)
        && !result.aborted
        && instagram_rate_limited(&format!("{}\n{}", result.stdout, result.stderr))
    {
        return response(
            StatusCode::TOO_MANY_REQUESTS,
            json!({
                "code": "INSTAGRAM_RATE_LIMITED",
                "error": "Instagram geçici olarak isteği sınırlıyor; biraz sonra tekrar dene."
            }),
        );
    }
    if result.code != Some(0)
        && !result.timed_out
        && !result.aborted
        && find_first_media(&input.workdir, input.video_mode).is_none()
        && !input.use_yt_dlp
        && !input.decoded_title.is_empty()
    {
        if let Some(id) = resolve_youtube_video_id(
            app,
            &shared.coordinator,
            root,
            &shared.python_cache,
            &input.decoded_title,
            &input.decoded_artist,
            input.expected_duration,
            None,
        )
        .await
        {
            let fallback = format!("https://www.youtube.com/watch?v={id}");
            if fallback != download_url && !*guard.cancel.borrow() {
                result = run_yt_dlp(
                    app,
                    shared,
                    root,
                    guard,
                    &input,
                    &fallback,
                    false,
                    primary.as_ref(),
                )
                .await;
            }
        }
    }
    if !is_instagram
        && result.code != Some(0)
        && !result.aborted
        && youtube_enforcement_signal(&format!("{}\n{}", result.stdout, result.stderr))
    {
        shared.queue.pause_for(60_000);
        shared
            .coordinator
            .note_youtube_failure(&format!("{}\n{}", result.stdout, result.stderr));
        return response(
            StatusCode::TOO_MANY_REQUESTS,
            json!({"code":YOUTUBE_RATE_LIMITED,"error":RATE_ERROR}),
        );
    }
    if result.aborted || *guard.cancel.borrow() {
        return abort();
    }
    if result.timed_out {
        return error(
            StatusCode::GATEWAY_TIMEOUT,
            "Indirme zaman asimina ugradi. Baglantiyi kontrol et ve tekrar dene.",
        );
    }
    if result.code != Some(0) {
        let output = format!("{}\n{}", result.stdout, result.stderr)
            .trim()
            .to_string();
        if !input.video_mode
            && input.format == AudioFormat::Opus
            && regex::Regex::new(r"(?i)requested format is not available")
                .unwrap()
                .is_match(&output)
        {
            return response(
                StatusCode::UNPROCESSABLE_ENTITY,
                json!({"code":"OPUS_UNAVAILABLE","error":"Bu parçada Opus ses akışı yok."}),
            );
        }
        if find_first_media(&input.workdir, input.video_mode).is_none() {
            // A sign-in or age wall is not a YouTube thing here; saying so
            // honestly ("gizli, giriş istiyor") beats a YouTube hint.
            if is_instagram {
                let message =
                    instagram_failure_message(&format!("{}\n{}", result.stdout, result.stderr));
                return error(StatusCode::BAD_GATEWAY, &message);
            }
            if let Some(wall) = crate::playback_api::friendly_youtube_error(&output) {
                return error(StatusCode::BAD_GATEWAY, wall);
            }
            let combined = output
                .chars()
                .rev()
                .take(1200)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<String>();
            let hint = if combined.to_lowercase().contains("ffmpeg") {
                " FFmpeg bulunamadi."
            } else {
                ""
            };
            let tail = combined
                .chars()
                .rev()
                .take(600)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<String>();
            return error(
                StatusCode::BAD_GATEWAY,
                format!("Indirme basarisiz oldu.{hint} {tail}").trim(),
            );
        }
    }
    let Some(audio_path) = find_first_media(&input.workdir, input.video_mode) else {
        let output = format!("{}\n{}", result.stdout, result.stderr)
            .trim()
            .chars()
            .take(800)
            .collect::<String>();
        return error(
            StatusCode::BAD_GATEWAY,
            format!("Dosya bulunamadi. {output}").trim(),
        );
    };
    let cover_asset = match cover_task {
        Some(task) => {
            let mut cancel = guard.cancel.subscribe();
            tokio::select! {
                biased;
                _ = wait_for_cancel(&mut cancel) => return abort(),
                asset = task => asset.ok().flatten(),
            }
        }
        None => None,
    };
    if *guard.cancel.borrow() {
        return abort();
    }
    if !input.video_mode && input.format == AudioFormat::Aac {
        let tags = crate::audio_tags::Tags {
            title: &input.decoded_title,
            artist: &input.decoded_artist,
            album: &input.decoded_album,
            cover: cover_asset.as_ref().map(|asset| asset.data.as_slice()),
        };
        let tag_started = now_ms();
        let outcome = crate::audio_tags::write(&audio_path, tags);
        let tag_ms = now_ms().saturating_sub(tag_started);
        match outcome {
            Ok(()) => crate::playback_api::timing_log(root, &format!("tags tag_ms={tag_ms}")),
            Err(reason) => crate::playback_api::timing_log(
                root,
                &format!("tags skipped tag_ms={tag_ms}: {reason}"),
            ),
        }
    }
    if *guard.cancel.borrow() {
        return abort();
    }
    if !input.video_mode {
        match inspect_audio_file(
            app,
            &shared.coordinator,
            &audio_path,
            Some(guard.cancel.subscribe()),
        )
        .await
        {
            Ok(inspected)
                if matches_audio_format(input.format, &inspected.codec, &inspected.ext) => {}
            Ok(_) => {
                return error(
                    StatusCode::BAD_GATEWAY,
                    "İndirilen dosya seçilen ses formatıyla eşleşmedi.",
                )
            }
            Err(_) if *guard.cancel.borrow() => return abort(),
            Err(_) => {
                return error(
                    StatusCode::BAD_GATEWAY,
                    "İndirilen ses dosyası doğrulanamadı.",
                )
            }
        }
    }
    if *guard.cancel.borrow() {
        return abort();
    }
    let Ok(downloaded_size) = fs::metadata(&audio_path).map(|stat| stat.len()) else {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Bilinmeyen hata: file metadata unavailable",
        );
    };
    if downloaded_size < 1024 {
        return error(
            StatusCode::BAD_GATEWAY,
            "Indirilen dosya cok kucuk, bozuk olabilir.",
        );
    }
    if downloaded_size
        > if input.video_mode {
            4096 * 1024 * 1024
        } else {
            300 * 1024 * 1024
        }
    {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "Dosya cok buyuk.");
    }
    let musics = crate::media::musics_dir(root);
    if fs::create_dir_all(&musics).is_err() {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "İndirilen dosya müzik klasörüne kaydedilemedi. Tekrar dene.",
        );
    }
    if *guard.cancel.borrow() {
        return abort();
    }
    let extension = audio_path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_else(|| ".m4a".into());
    let stored_name = match move_claiming_name(
        &audio_path,
        &musics,
        &format!("{}{extension}", input.display_base),
    ) {
        Ok(name) => name,
        Err(_) => {
            return error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "İndirilen dosya müzik klasörüne kaydedilemedi. Tekrar dene.",
            )
        }
    };
    let stored_path = musics.join(&stored_name);
    if *guard.cancel.borrow() {
        let _ = fs::remove_file(&stored_path);
        return abort();
    }
    if fs::metadata(&stored_path)
        .map(|stat| stat.len() == 0)
        .unwrap_or(true)
    {
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "İndirilen dosya müzik klasörüne kaydedilemedi. Tekrar dene.",
        );
    }
    let library_id = uuid::Uuid::new_v4().to_string();
    let origin =
        (input.source == "spotify" || input.source == "youtube" || input.source == "instagram")
            .then_some(input.source.as_str());
    if *guard.cancel.borrow() {
        let _ = fs::remove_file(&stored_path);
        return abort();
    }
    let cover_file = cover_asset.and_then(|asset| {
        let stem = stored_name.strip_suffix(&extension).unwrap_or(&stored_name);
        write_file_claiming_name(&musics, &format!("{stem}{}", asset.extension), &asset.data).ok()
    });
    if *guard.cancel.borrow() {
        if let Some(cover) = &cover_file {
            let _ = fs::remove_file(musics.join(cover));
        }
        let _ = fs::remove_file(&stored_path);
        return abort();
    }
    let mut entry = Map::new();
    entry.insert(
        "title".into(),
        json!(truncate_code_points(
            if input.decoded_title.is_empty() {
                &input.display_base
            } else {
                &input.decoded_title
            },
            80
        )),
    );
    entry.insert(
        "artist".into(),
        json!(truncate_code_points(&input.decoded_artist, 80)),
    );
    entry.insert(
        "album".into(),
        json!(truncate_code_points(&input.decoded_album, 80)),
    );
    if let Some(origin) = origin {
        entry.insert("origin".into(), json!(origin));
    }
    if let Some(cover) = &cover_file {
        entry.insert("coverFile".into(), json!(cover));
    }
    if let Some(external) = &input.external_id {
        entry.insert("externalId".into(), json!(external));
    }
    entry.insert("libraryId".into(), json!(library_id));
    if input.podcast {
        entry.insert("podcast".into(), json!(true));
    }
    if input.video_mode {
        entry.insert("videoHeight".into(), json!(input.video_height));
    }
    entry.insert("updatedAt".into(), json!(now_ms()));
    if *guard.cancel.borrow() {
        if let Some(cover) = &cover_file {
            let _ = fs::remove_file(musics.join(cover));
        }
        let _ = fs::remove_file(&stored_path);
        return abort();
    }
    let lock = crate::file_lock::acquire_file_lock(
        &musics.join(".turkify-meta.json"),
        crate::file_lock::LockOwner::Rust,
        Duration::from_secs(10),
    );
    let mut metadata_saved = false;
    if let Ok(_guard) = lock {
        if let Some(mut record) = read_track_meta_raw(&musics) {
            record.insert(stored_name.clone(), Value::Object(entry));
            metadata_saved = write_track_meta(&musics, &record).is_ok();
        }
    }
    if !metadata_saved {
        if let Some(cover) = &cover_file {
            let _ = fs::remove_file(musics.join(cover));
        }
        let _ = fs::remove_file(&stored_path);
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Parca bilgisi kaydedilemedi. Tekrar dene.",
        );
    }
    let mut headers = http::HeaderMap::new();
    headers.insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_str(content_type_for_ext(&extension)).unwrap(),
    );
    headers.insert(
        "x-file-size",
        http::HeaderValue::from_str(&downloaded_size.to_string()).unwrap(),
    );
    headers.insert(
        http::header::CONTENT_DISPOSITION,
        http::HeaderValue::from_str(&build_content_disposition(&stored_name)).unwrap(),
    );
    headers.insert(
        "x-saved-file",
        http::HeaderValue::from_str(&encode_uri_component(&stored_name)).unwrap(),
    );
    headers.insert(
        "x-library-id",
        http::HeaderValue::from_str(&library_id).unwrap(),
    );
    for (name, value) in [
        ("x-track-title", &input.title),
        ("x-track-artist", &input.artist),
        ("x-track-album", &input.album),
        ("x-track-cover", &input.cover),
    ] {
        if !value.is_empty() {
            headers.insert(
                name,
                http::HeaderValue::from_str(&encode_uri_component(value)).unwrap(),
            );
        }
    }
    if input.video_mode {
        let mut response = response(StatusCode::OK, json!({"ok":true}));
        *response.headers_mut() = headers;
        return response;
    }
    match fs::read(&stored_path) {
        Ok(data) => {
            let stream = futures_util::stream::once(async move {
                Ok::<Frame<Bytes>, BodyError>(Frame::data(Bytes::from(data)))
            });
            let mut response = Response::new(StreamBody::new(stream).boxed_unsync());
            *response.status_mut() = StatusCode::OK;
            *response.headers_mut() = headers;
            response
        }
        Err(io_error) => error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!(
                "Bilinmeyen hata: {}",
                io_error.to_string().chars().take(500).collect::<String>()
            ),
        ),
    }
}

/// Instagram's own throttle wording. It must not reach the YouTube pause /
/// backoff machinery: a login-walled post is not a YouTube bot check.
fn instagram_rate_limited(output: &str) -> bool {
    let lower = output.to_lowercase();
    [
        "429",
        "too many requests",
        "rate limit",
        "please wait a few minutes",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// A yt-dlp failure for an Instagram post, said plainly. The post is private,
/// gone or behind a login; retrying on YouTube would hand the user something
/// they never asked for.
fn instagram_failure_message(output: &str) -> String {
    let lower = output.to_lowercase();
    let missing = [
        "private",
        "login",
        "sign in",
        "not available",
        "unavailable",
        "404",
        "forbidden",
        "not found",
    ]
    .iter()
    .any(|needle| lower.contains(needle));
    if missing {
        "Bu Instagram içeriği gizli, silinmiş veya giriş istiyor.".to_string()
    } else {
        "Instagram içeriği indirilemedi.".to_string()
    }
}

fn video_selector(height: u32, format: AudioFormat) -> (String, String) {
    let height = height.max(144);
    let selector = if format == AudioFormat::Opus {
        format!("bv*[height<={height}][ext=webm]+ba[ext=webm]/bv*[height<={height}][ext=webm]+ba[acodec=opus]/bv*[height<={height}]+ba[ext=webm]/b[height<={height}][ext=webm]/bv*[height<={height}]+ba/b[height<={height}]")
    } else {
        format!("bv*[height<={height}][ext=mp4]+ba[ext=m4a]/bv*[height<={height}]+ba[ext=m4a]/b[height<={height}][ext=mp4]/bv*[height<={height}]+ba/b[height<={height}]")
    };
    (
        selector,
        if format == AudioFormat::Opus {
            "webm".into()
        } else {
            "mp4".into()
        },
    )
}

async fn run_yt_dlp(
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    root: &Path,
    guard: &JobGuard,
    input: &DownloadInput,
    url: &str,
    fallback: bool,
    override_selector: Option<&(String, String)>,
) -> CommandResult {
    let template = input
        .workdir
        .join(format!("{}.%(ext)s", input.display_base.replace('%', "%%")));
    let mut params = crate::media_extract::base_params(root, fallback, true);
    params["formatSelector"] = json!(override_selector
        .map(|value| value.0.clone())
        .unwrap_or_else(|| input.format.probe_selector().into()));
    params["outputTemplate"] = json!(template.to_string_lossy());
    params["embedMetadata"] = json!(input.video_mode || input.format == AudioFormat::Opus);
    if let Some((_, merge)) = override_selector {
        params["mergeOutputFormat"] = json!(merge);
    }
    if let Some(dir) = bundled_ffmpeg_dir() {
        params["ffmpegDir"] = json!(dir.to_string_lossy());
    }
    let progress_shared = shared.clone();
    let progress_id = input.progress_id.clone();
    let progress = Arc::new(move |value: f64| {
        on_progress(&progress_shared, &progress_id, value.floor() as u64)
    });
    let outcome = crate::media_extract::download_media(
        app,
        &shared.coordinator,
        &shared.python_cache,
        root,
        url,
        params,
        if input.video_mode { 300_000 } else { 120_000 },
        Some(guard.cancel.subscribe()),
        Some(progress),
    )
    .await;
    crate::media_extract::command_result(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_json_bodies_are_rejected_with_413() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let payload = vec![b'a'; MAX_JSON_BODY_BYTES + 1];
            let body = http_body_util::Full::new(Bytes::from(payload));
            let rejection = read_json_body(body).await.expect_err("oversized body accepted");
            assert_eq!(rejection.status(), StatusCode::PAYLOAD_TOO_LARGE);

            let ok_body = http_body_util::Full::new(Bytes::from_static(b"{\"progressId\":\"abc\"}"));
            let parsed = read_json_body(ok_body).await.expect("small body rejected");
            assert_eq!(parsed["progressId"], json!("abc"));
        });
    }

    #[test]
    fn a_cache_served_download_skips_the_five_second_gap() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let queue = Arc::new(ServerDownloadQueue::new());
            let (_first_cancel, first_rx) = watch::channel(false);
            drop(queue.acquire_for(false, false, first_rx).await.unwrap());
            let (_second_cancel, second_rx) = watch::channel(false);
            let started = std::time::Instant::now();
            let _permit = queue.acquire_for(true, true, second_rx).await.unwrap();
            assert!(started.elapsed() < Duration::from_millis(1_000));
        });
    }

    #[test]
    fn queue_has_one_active_and_codec_priority() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let queue = Arc::new(ServerDownloadQueue::new());
            let (_cancel, first_cancel) = watch::channel(false);
            let first = queue.acquire(false, first_cancel).await.unwrap();
            assert!(queue.state.lock().unwrap().active);
            let second_queue = queue.clone();
            let (_cancel, second_cancel) = watch::channel(false);
            let waiting =
                tokio::spawn(async move { second_queue.acquire(true, second_cancel).await });
            tokio::time::sleep(Duration::from_millis(20)).await;
            assert!(!waiting.is_finished());
            drop(first);
            let second = waiting.await.unwrap().unwrap();
            assert!(queue.state.lock().unwrap().active);
            drop(second);
        });
    }

    #[test]
    fn queued_waiter_wakes_when_release_races_registration() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            for _ in 0..100 {
                let queue = Arc::new(ServerDownloadQueue::new());
                let (_first_tx, first_rx) = watch::channel(false);
                let first = queue.acquire(false, first_rx).await.unwrap();
                let waiting_queue = queue.clone();
                let (_second_tx, second_rx) = watch::channel(false);
                let waiting = tokio::spawn(async move {
                    waiting_queue.acquire(false, second_rx).await
                });
                tokio::task::yield_now().await;
                drop(first);
                queue.state.lock().unwrap().last_finished = None;
                let permit = tokio::time::timeout(Duration::from_secs(1), waiting)
                    .await
                    .expect("queue lost its wakeup")
                    .unwrap()
                    .unwrap();
                drop(permit);
            }
        });
    }

    #[test]
    fn instagram_rows_use_the_canonical_url_and_never_fall_back_to_youtube() {
        // The route itself is exercised through the shared helpers: the parse
        // must be strict, the URL canonical, the external id stable.
        let link = crate::instagram::parse_instagram_url(
            "https://www.instagram.com/reels/ABCDE12345/?igsh=abc",
        )
        .expect("valid reel rejected");
        assert_eq!(link.shortcode, "ABCDE12345");
        assert_eq!(
            format!("instagram-{}", link.shortcode),
            "instagram-ABCDE12345"
        );
        assert_eq!(
            link.canonical_url,
            "https://www.instagram.com/reel/ABCDE12345/"
        );
        for raw in [
            "https://evil.example/reel/ABCDE12345/",
            "https://127.0.0.1/p/ABCDE12345/",
            "https://localhost/reel/ABCDE12345/",
            "https://www.instagram.com:8080/p/ABCDE12345/",
            "https://www.instagram.com/p/shor/",
            "soon",
            "",
        ] {
            assert!(
                crate::instagram::parse_instagram_url(raw).is_none(),
                "{raw}"
            );
        }
    }

    #[test]
    fn instagram_failures_are_reported_honestly() {
        assert_eq!(
            instagram_failure_message("ERROR: This content is private"),
            "Bu Instagram içeriği gizli, silinmiş veya giriş istiyor."
        );
        assert_eq!(
            instagram_failure_message("ERROR: HTTP Error 404: Not Found"),
            "Bu Instagram içeriği gizli, silinmiş veya giriş istiyor."
        );
        assert_eq!(
            instagram_failure_message("ERROR: unable to download webpage"),
            "Instagram içeriği indirilemedi."
        );
        assert!(instagram_rate_limited(
            "ERROR: HTTP Error 429: Too Many Requests"
        ));
        assert!(!instagram_rate_limited("ERROR: private content"));
    }
}
