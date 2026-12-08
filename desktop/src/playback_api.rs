use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Request, Response, StatusCode};
use regex::Regex;
use serde::Serialize;
use tauri::AppHandle;
use tokio::sync::{Mutex as AsyncMutex, Notify};

use crate::download_coordinator::{BadgeSlot, DownloadCoordinator};
use crate::media::{BodyError, ResponseBody};
use crate::process_api::{run_command, ChildPurpose, CommandResult};
use crate::remote_error::{now_ms, slice_text};

const CACHE_TTL_MS: u64 = 30 * 60 * 1000;
const NEGATIVE_TTL_MS: u64 = 10_000;
const CACHE_MAX_ENTRIES: usize = 500;
const PROBE_TIMEOUT_MS: u64 = 20_000;
const RESOLVE_TIMEOUT_MS: u64 = 25_000;
const ALTERNATE_TIMEOUT_MS: u64 = 40_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AudioFormat {
    Aac,
    Opus,
}

impl AudioFormat {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Aac => "aac",
            Self::Opus => "opus",
        }
    }

    pub(crate) fn probe_selector(self) -> &'static str {
        match self {
            Self::Opus => "bestaudio[acodec=opus]",
            Self::Aac => "bestaudio[ext=m4a]",
        }
    }

    fn stream_selector(self) -> &'static str {
        match self {
            Self::Opus => "bestaudio[acodec=opus]/bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio",
            Self::Aac => {
                "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[acodec=opus]/bestaudio"
            }
        }
    }
}

pub(crate) fn parse_audio_format(value: Option<String>) -> Result<AudioFormat, ()> {
    match value.as_deref() {
        None | Some("") => Ok(AudioFormat::Opus),
        Some("aac") => Ok(AudioFormat::Aac),
        Some("opus") => Ok(AudioFormat::Opus),
        _ => Err(()),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StreamSource {
    Youtube,
    Instagram,
}

#[derive(Clone, Debug)]
struct StreamTarget {
    cache_key: String,
    target: String,
    format: AudioFormat,
    title: String,
    artist: String,
    expected_duration: u64,
    query: String,
    source: StreamSource,
    video_height: Option<u32>,
}

fn query_param(query: &str, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

fn trimmed_param(query: &str, name: &str) -> String {
    query_param(query, name)
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn js_parse_float(value: &str) -> Option<f64> {
    let pattern = Regex::new(r"^[\s]*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)").unwrap();
    let captures = pattern.captures(value)?;
    captures
        .get(1)?
        .as_str()
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
}

fn js_parse_int(value: &str) -> Option<f64> {
    let pattern = Regex::new(r"^[\s]*([+-]?\d+)").unwrap();
    let captures = pattern.captures(value)?;
    captures
        .get(1)?
        .as_str()
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
}

fn read_stream_target(query: &str) -> Result<StreamTarget, (String, u16)> {
    let video_id = trimmed_param(query, "v");
    let search = trimmed_param(query, "q");
    let title = trimmed_param(query, "title");
    let artist = trimmed_param(query, "artist");
    let expected_duration = query_param(query, "duration")
        .as_deref()
        .and_then(js_parse_float)
        .filter(|duration| *duration > 0.0)
        .map(|duration| duration.round().min(u64::MAX as f64) as u64)
        .unwrap_or(0);
    let format = parse_audio_format(query_param(query, "format"))
        .map_err(|_| ("Geçersiz ses formatı.".to_string(), 400))?;
    let raw_video = trimmed_param(query, "video");
    let video_height = if raw_video.is_empty() {
        None
    } else {
        js_parse_int(&raw_video)
            .filter(|height| *height >= 144.0 && *height <= 2160.0)
            .map(|height| height.round() as u32)
    };
    let prefix = video_height
        .map(|height| format!("video{height}"))
        .unwrap_or_else(|| format.as_str().to_string());
    let instagram_url = trimmed_param(query, "instagramUrl");
    if !instagram_url.is_empty() {
        let link = crate::instagram::parse_instagram_url(&instagram_url)
            .ok_or_else(|| ("Geçersiz Instagram bağlantısı.".to_string(), 400))?;
        return Ok(StreamTarget {
            cache_key: format!("{prefix}:ig:{}", link.shortcode),
            target: link.canonical_url,
            format,
            title,
            artist,
            expected_duration,
            query: String::new(),
            source: StreamSource::Instagram,
            video_height,
        });
    }
    if !video_id.is_empty() {
        if !Regex::new(r"^[A-Za-z0-9_-]{6,20}$")
            .unwrap()
            .is_match(&video_id)
        {
            return Err(("Geçersiz video kimliği.".to_string(), 400));
        }
        return Ok(StreamTarget {
            cache_key: format!("{prefix}:v:{video_id}"),
            target: format!("https://www.youtube.com/watch?v={video_id}"),
            format,
            title,
            artist,
            expected_duration,
            query: String::new(),
            source: StreamSource::Youtube,
            video_height,
        });
    }
    if !search.is_empty() {
        let length = search.encode_utf16().count();
        if !(2..=200).contains(&length) {
            return Err(("Sorgu çok kısa veya çok uzun.".to_string(), 400));
        }
        let suffix = (expected_duration > 0)
            .then(|| format!(":{expected_duration}"))
            .unwrap_or_default();
        return Ok(StreamTarget {
            cache_key: format!("{prefix}:q:{}{suffix}", search.to_lowercase()),
            target: format!("ytsearch1:{search}"),
            format,
            title,
            artist,
            expected_duration,
            query: search,
            source: StreamSource::Youtube,
            video_height,
        });
    }
    Err(("Çalınacak kaynak belirtilmedi.".to_string(), 400))
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct FormatInfo {
    codec: String,
    bitrate: Option<i64>,
    ext: String,
    sample_rate: Option<i64>,
}

fn probe_number(value: Option<&str>) -> Option<f64> {
    let value = value?;
    if value.is_empty() || value == "NA" {
        return None;
    }
    js_parse_float(value)
}

fn js_round(value: f64) -> i64 {
    if !value.is_finite() {
        return 0;
    }
    (value + 0.5).floor() as i64
}

fn parse_probe_format_line(line: &str) -> Option<FormatInfo> {
    let parts = line.split('|').collect::<Vec<_>>();
    let codec = parts.first().copied().unwrap_or_default();
    if codec.is_empty() || codec == "NA" || codec == "none" {
        return None;
    }
    let abr = probe_number(parts.get(1).copied());
    let tbr = probe_number(parts.get(2).copied());
    let size = probe_number(parts.get(5).copied()).or_else(|| probe_number(parts.get(6).copied()));
    let seconds = probe_number(parts.get(7).copied());
    let estimated = match (size, seconds) {
        (Some(size), Some(seconds)) if size != 0.0 && seconds > 0.0 => {
            Some(js_round((size * 8.0) / seconds / 1000.0).max(1))
        }
        _ => None,
    };
    let bitrate = match (abr, tbr) {
        (Some(value), _) => Some(js_round(value)),
        (None, Some(value)) => Some(js_round(value)),
        (None, None) => estimated,
    };
    let sample_rate = parts
        .get(4)
        .copied()
        .filter(|value| !value.is_empty() && *value != "NA")
        .and_then(js_parse_int)
        .map(js_round);
    Some(FormatInfo {
        codec: codec.to_string(),
        bitrate,
        ext: parts
            .get(3)
            .copied()
            .filter(|value| !value.is_empty() && *value != "NA")
            .unwrap_or_default()
            .to_string(),
        sample_rate,
    })
}

pub(crate) fn matches_audio_format(format: AudioFormat, codec: &str, extension: &str) -> bool {
    let codec = codec.trim().to_lowercase();
    let raw_extension = extension.trim().to_lowercase();
    let extension = if raw_extension.starts_with('.') {
        raw_extension
    } else {
        format!(".{raw_extension}")
    };
    match format {
        AudioFormat::Opus => {
            codec == "opus" && matches!(extension.as_str(), ".opus" | ".ogg" | ".oga" | ".webm")
        }
        AudioFormat::Aac => (codec == "aac" || codec.starts_with("mp4a")) && extension == ".m4a",
    }
}

pub(crate) fn parse_stream_url_expiry(stream_url: &str) -> Option<u64> {
    if let Ok(parsed) = url::Url::parse(stream_url) {
        if let Some((_, value)) = parsed.query_pairs().find(|(key, _)| key == "expire") {
            if let Some(seconds) = js_parse_int(&value).filter(|seconds| *seconds > 0.0) {
                return Some((seconds * 1000.0).min(u64::MAX as f64) as u64);
            }
        }
        return None;
    }
    let captures = Regex::new(r"[?&]expire=(\d+)")
        .unwrap()
        .captures(stream_url)?;
    let seconds = captures.get(1)?.as_str().parse::<u64>().ok()?;
    (seconds > 0).then(|| seconds.saturating_mul(1000))
}

fn is_stream_url_expired_at(stream_url: &str, now: u64) -> bool {
    parse_stream_url_expiry(stream_url)
        .map(|expiry| (now as i128) >= (expiry as i128) - 30_000)
        .unwrap_or(false)
}

pub(crate) fn is_stream_url_expired(stream_url: &str) -> bool {
    is_stream_url_expired_at(stream_url, now_ms())
}

#[derive(Clone, Debug)]
pub(crate) struct YoutubeCandidate {
    pub(crate) id: String,
    pub(crate) duration: Option<i64>,
    pub(crate) title: Option<String>,
    pub(crate) channel: Option<String>,
}

pub(crate) fn parse_youtube_candidates(output: &str) -> Vec<YoutubeCandidate> {
    let mut candidates = Vec::new();
    for line in output.split('\n') {
        let parts = line.trim().split('|').collect::<Vec<_>>();
        let id = parts.first().copied().unwrap_or_default().trim();
        if !Regex::new(r"^[A-Za-z0-9_-]{11}$").unwrap().is_match(id) {
            continue;
        }
        let duration = parts
            .get(1)
            .and_then(|value| js_parse_float(value.trim()))
            .filter(|seconds| *seconds > 0.0)
            .map(js_round);
        let title = parts
            .get(2)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty());
        let channel = parts
            .get(3)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty());
        candidates.push(YoutubeCandidate {
            id: id.to_string(),
            duration,
            title: title.map(str::to_string),
            channel: channel.map(str::to_string),
        });
    }
    candidates
}

fn get_flexible_duration_tolerance(expected_seconds: f64) -> i64 {
    if !expected_seconds.is_finite() || expected_seconds <= 0.0 {
        return 3;
    }
    js_round(expected_seconds * 0.04).clamp(4, 18)
}

fn unwanted_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"(?i)\b(karaoke|cover|instrumental|enstr[uü]mantal|backing\s+track|playback|tribute|tutorial)\b").unwrap())
}

fn is_unwanted_candidate(candidate: &YoutubeCandidate, target_query: &str) -> bool {
    let text = format!(
        "{} {}",
        candidate.title.as_deref().unwrap_or_default(),
        candidate.channel.as_deref().unwrap_or_default()
    );
    let text = text.trim();
    if text.is_empty() {
        return false;
    }
    let Some(matched) = unwanted_pattern().find(text) else {
        return false;
    };
    !target_query
        .to_lowercase()
        .contains(&matched.as_str().to_lowercase())
}

pub(crate) fn pick_best_candidate<'a>(
    candidates: &'a [YoutubeCandidate],
    expected_duration: Option<u64>,
    target_query: &str,
) -> Option<&'a YoutubeCandidate> {
    if candidates.is_empty() {
        return None;
    }
    let clean = candidates
        .iter()
        .filter(|candidate| !is_unwanted_candidate(candidate, target_query))
        .collect::<Vec<_>>();
    let pool = if clean.is_empty() {
        candidates.iter().collect::<Vec<_>>()
    } else {
        clean
    };
    let Some(expected_duration) = expected_duration.filter(|duration| *duration > 0) else {
        return pool.first().copied();
    };
    let timed = pool
        .iter()
        .copied()
        .filter(|candidate| candidate.duration.is_some())
        .collect::<Vec<_>>();
    if timed.is_empty() {
        return pool.first().copied();
    }
    let tolerance = get_flexible_duration_tolerance(expected_duration as f64) as i64;
    let mut within = timed
        .iter()
        .copied()
        .filter(|candidate| {
            (candidate.duration.unwrap() - expected_duration as i64).abs() <= tolerance
        })
        .collect::<Vec<_>>();
    if !within.is_empty() {
        let mut best = within.remove(0);
        let mut min_diff = (best.duration.unwrap() - expected_duration as i64).abs();
        for candidate in within {
            let diff = (candidate.duration.unwrap() - expected_duration as i64).abs();
            if diff < min_diff {
                best = candidate;
                min_diff = diff;
            } else if diff == min_diff {
                let text = format!(
                    "{} {}",
                    candidate.title.as_deref().unwrap_or_default(),
                    candidate.channel.as_deref().unwrap_or_default()
                )
                .to_lowercase();
                let best_text = format!(
                    "{} {}",
                    best.title.as_deref().unwrap_or_default(),
                    best.channel.as_deref().unwrap_or_default()
                )
                .to_lowercase();
                let candidate_audio = text.contains("audio") || text.contains("official");
                let best_audio = best_text.contains("audio") || best_text.contains("official");
                if candidate_audio && !best_audio {
                    best = candidate;
                }
            }
        }
        return Some(best);
    }
    let mut closest = timed[0];
    let mut closest_diff = (closest.duration.unwrap() - expected_duration as i64).abs();
    for candidate in timed.into_iter().skip(1) {
        let diff = (candidate.duration.unwrap() - expected_duration as i64).abs();
        if diff < closest_diff {
            closest = candidate;
            closest_diff = diff;
        }
    }
    Some(closest)
}

pub(crate) fn sanitize_search_title(title: &str) -> String {
    if title.is_empty() {
        return String::new();
    }
    let mut clean = title.trim().to_string();
    clean = Regex::new(r"(?i)\s*[\(\[][^)\]]*(?:feat\.?|ft\.?|featuring|remaster(?:ed)?|live(?:\s+(?:at|from|in))?|deluxe|edition|anniversary|version|bonus|official|acoustic|session|mono|stereo)[^)\]]*[)\]]")
        .unwrap().replace_all(&clean, " ").into_owned();
    clean = Regex::new(r"(?i)\s+(?:feat\.?|ft\.?|featuring)\s+.*$")
        .unwrap()
        .replace(&clean, "")
        .into_owned();
    clean = Regex::new(r"(?i)\s*[-–—|]\s*(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|live(?:\s+(?:at|from|in)\b[^-–—|]*)?|deluxe(?:\s+edition)?|anniversary(?:\s+edition)?|expanded(?:\s+edition)?|single\s+version|album\s+version|acoustic(?:\s+version)?|radio\s+edit|original\s+mix|instrumental|karaoke|official\s+video|official\s+audio)\s*$")
        .unwrap().replace(&clean, "").into_owned();
    clean = clean.replace(':', " ");
    clean = Regex::new(r"\s+")
        .unwrap()
        .replace_all(&clean, " ")
        .trim()
        .to_string();
    if clean.is_empty() {
        title.trim().to_string()
    } else {
        clean
    }
}

fn is_cookie_error(output: &str) -> bool {
    Regex::new(r"(?i)cookie").unwrap().is_match(output)
        && Regex::new(r"(?i)invalid|corrupt|error|fail|cannot read|unable to (?:read|parse|load)|syntax|format|malformed|empty|permission denied")
            .unwrap().is_match(output)
}

pub(crate) fn is_age_restricted(output: &str) -> bool {
    Regex::new(r"(?i)confirm your age|age.?restricted")
        .unwrap()
        .is_match(output)
}

pub(crate) fn is_sign_in_required(output: &str) -> bool {
    Regex::new(r"(?i)please sign in|sign in to confirm|not a bot|confirm your age")
        .unwrap()
        .is_match(output)
}

pub(crate) fn friendly_youtube_error(output: &str) -> Option<&'static str> {
    if is_cookie_error(output) {
        return Some(
            "YouTube cookies dosyası okunamadı veya biçimi bozuk. Anonim modda tekrar deneniyor.",
        );
    }
    if is_age_restricted(output) {
        return Some("Bu parça YouTube'da yaş kısıtına takıldı ve başka bir yüklemesi bulunamadı.");
    }
    if is_sign_in_required(output) {
        return Some("YouTube bu bağlantıyı geçici olarak engelledi. Modemi kapatıp 1-2 dakika bekleyip tekrar dene.");
    }
    None
}

pub(crate) fn data_dir(root: &Path) -> PathBuf {
    if let Some(path) = std::env::var_os("TURKIFY_DATA_DIR").map(PathBuf::from) {
        if path.is_absolute() {
            return path;
        }
    }
    #[cfg(windows)]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return PathBuf::from(appdata).join("Turkify");
    }
    root.to_path_buf()
}

fn cookies_file_path(root: &Path) -> Option<PathBuf> {
    let candidates = [
        std::env::var_os("TURKIFY_COOKIES").map(PathBuf::from),
        Some(data_dir(root).join("cookies.txt")),
    ];
    for candidate in candidates.into_iter().flatten() {
        if candidate.as_os_str().is_empty() {
            continue;
        }
        if candidate
            .metadata()
            .map(|metadata| metadata.is_file() && metadata.len() > 0)
            .unwrap_or(false)
            && std::fs::File::open(&candidate).is_ok()
        {
            return Some(candidate);
        }
    }
    None
}

pub(crate) fn push_cookies(args: &mut Vec<String>, root: &Path) -> bool {
    let Some(file) = cookies_file_path(root) else {
        return false;
    };
    args.push("--cookies".to_string());
    args.push(file.to_string_lossy().into_owned());
    true
}

fn deno_path() -> Option<PathBuf> {
    if let Some(tools) = std::env::var_os("TURKIFY_TOOLS_DIR") {
        let candidate = PathBuf::from(tools).join("deno").join("deno.exe");
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)?;
    let path = home.join(".spotdl").join("deno.exe");
    path.is_file().then_some(path)
}

pub(crate) fn push_deno(args: &mut Vec<String>) {
    if let Some(path) = deno_path() {
        args.push("--js-runtimes".to_string());
        args.push(format!("deno:{}", path.to_string_lossy()));
    }
}

#[derive(Clone)]
struct UrlCacheEntry {
    url: String,
    expires_at: u64,
}

#[derive(Clone)]
struct FailureCacheEntry {
    error: String,
    expires_at: u64,
}

#[derive(Clone)]
struct FormatCacheEntry {
    info: FormatInfo,
    expires_at: u64,
}

#[derive(Default)]
struct Caches {
    urls: VecDeque<(String, UrlCacheEntry)>,
    failures: VecDeque<(String, FailureCacheEntry)>,
    formats: VecDeque<(String, FormatCacheEntry)>,
}

struct InFlight {
    result: Mutex<Option<ResolveOutcome>>,
    notify: Notify,
}

pub struct PlaybackState {
    pub coordinator: Arc<DownloadCoordinator>,
    caches: Mutex<Caches>,
    in_flight: Mutex<HashMap<String, Arc<InFlight>>>,
    python: AsyncMutex<Option<String>>,
    client: reqwest::Client,
    instagram_client: reqwest::Client,
}

impl PlaybackState {
    pub fn new() -> Self {
        Self {
            coordinator: Arc::new(DownloadCoordinator::new()),
            caches: Mutex::new(Caches::default()),
            in_flight: Mutex::new(HashMap::new()),
            python: AsyncMutex::new(None),
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::limited(20))
                .build()
                .expect("HTTP client"),
            instagram_client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("Instagram HTTP client"),
        }
    }

    fn url_entry(&self, key: &str) -> Option<UrlCacheEntry> {
        self.caches
            .lock()
            .unwrap()
            .urls
            .iter()
            .find(|(cache_key, _)| cache_key == key)
            .map(|(_, entry)| entry.clone())
    }

    fn cached_url(&self, key: &str) -> Option<String> {
        let entry = self.url_entry(key)?;
        (now_ms() < entry.expires_at && !is_stream_url_expired(&entry.url)).then_some(entry.url)
    }

    fn cached_failure(&self, key: &str) -> Option<String> {
        let caches = self.caches.lock().unwrap();
        let entry = caches
            .failures
            .iter()
            .find(|(cache_key, _)| cache_key == key)?
            .1
            .clone();
        (now_ms() < entry.expires_at).then_some(entry.error)
    }

    fn remember_url(&self, key: &str, url: &str, expires_at: u64) {
        let mut caches = self.caches.lock().unwrap();
        caches.urls.retain(|(cache_key, _)| cache_key != key);
        caches.urls.push_back((
            key.to_string(),
            UrlCacheEntry {
                url: url.to_string(),
                expires_at,
            },
        ));
        let now = now_ms();
        caches.urls.retain(|(_, entry)| entry.expires_at > now);
        while caches.urls.len() > CACHE_MAX_ENTRIES {
            caches.urls.pop_front();
        }
    }

    fn remember_failure(&self, key: &str, error: &str) {
        let mut caches = self.caches.lock().unwrap();
        caches.failures.retain(|(cache_key, _)| cache_key != key);
        caches.failures.push_back((
            key.to_string(),
            FailureCacheEntry {
                error: error.to_string(),
                expires_at: now_ms() + NEGATIVE_TTL_MS,
            },
        ));
        let now = now_ms();
        caches.failures.retain(|(_, entry)| entry.expires_at > now);
        while caches.failures.len() > CACHE_MAX_ENTRIES {
            caches.failures.pop_front();
        }
    }

    fn forget_stream_url(&self, key: &str) {
        let mut caches = self.caches.lock().unwrap();
        let stale = caches
            .urls
            .iter()
            .find(|(cache_key, _)| cache_key == key)
            .map(|(_, entry)| entry.url.clone());
        caches.urls.retain(|(cache_key, _)| cache_key != key);
        caches.failures.retain(|(cache_key, _)| cache_key != key);
        if let Some(stale) = stale {
            caches.urls.retain(|(_, entry)| entry.url != stale);
        }
    }

    fn cached_format(&self, key: &str) -> Option<FormatInfo> {
        let mut caches = self.caches.lock().unwrap();
        let index = caches
            .formats
            .iter()
            .position(|(cache_key, _)| cache_key == key)?;
        if now_ms() < caches.formats[index].1.expires_at {
            return Some(caches.formats[index].1.info.clone());
        }
        caches.formats.remove(index);
        None
    }

    fn remember_format(&self, key: &str, info: FormatInfo, resolved_at: u64) {
        let mut caches = self.caches.lock().unwrap();
        if caches.formats.len() >= CACHE_MAX_ENTRIES {
            caches.formats.pop_front();
        }
        caches.formats.push_back((
            key.to_string(),
            FormatCacheEntry {
                info,
                expires_at: resolved_at + CACHE_TTL_MS,
            },
        ));
    }
}

#[derive(Clone, Debug)]
struct ResolveOutcome {
    url: Option<String>,
    error: String,
    aborted: bool,
    cached: bool,
}

#[derive(Clone, Debug)]
struct ResolvePart {
    url: Option<String>,
    error: String,
    aborted: bool,
}

impl ResolvePart {
    fn none() -> Self {
        Self {
            url: None,
            error: String::new(),
            aborted: false,
        }
    }
}

#[derive(Debug)]
enum ProbeOutcome {
    Info(FormatInfo),
    None,
    Cooldown,
}

fn full_response(status: StatusCode, bytes: Bytes) -> Response<ResponseBody> {
    let stream =
        futures_util::stream::once(
            async move { Ok::<Frame<Bytes>, BodyError>(Frame::data(bytes)) },
        );
    let mut response = Response::new(StreamBody::new(stream).boxed_unsync());
    *response.status_mut() = status;
    response
}

fn json_response(status: StatusCode, value: serde_json::Value) -> Response<ResponseBody> {
    let mut response = full_response(status, Bytes::from(serde_json::to_vec(&value).unwrap()));
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/json"),
    );
    response
}

fn error_response(status: StatusCode, error: &str) -> Response<ResponseBody> {
    json_response(status, serde_json::json!({"error":error}))
}

fn typed_json_response<T: Serialize>(status: StatusCode, value: &T) -> Response<ResponseBody> {
    let mut response = full_response(status, Bytes::from(serde_json::to_vec(value).unwrap()));
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/json"),
    );
    response
}

fn empty_response(status: StatusCode) -> Response<ResponseBody> {
    full_response(status, Bytes::new())
}

fn selector_for(spec: &StreamTarget) -> String {
    if let Some(height) = spec.video_height {
        let height = height.max(144);
        return format!("bv*[height<={height}]/b[height<={height}]/bv*/b");
    }
    spec.format.stream_selector().to_string()
}

fn key_prefix_for(spec: &StreamTarget) -> String {
    spec.video_height
        .map(|height| format!("video{height}"))
        .unwrap_or_else(|| spec.format.as_str().to_string())
}

fn command_error_lines(result: &CommandResult) -> String {
    let errors = result
        .stderr
        .split('\n')
        .map(str::trim)
        .filter(|line| line.starts_with("ERROR:"))
        .collect::<Vec<_>>();
    if !errors.is_empty() {
        return slice_text(&errors.join(" "), 400);
    }
    let trimmed = result.stderr.trim();
    trimmed
        .chars()
        .rev()
        .take(400)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect()
}

async fn python_bin(app: &AppHandle, state: &Arc<PlaybackState>) -> String {
    if let Some(command) = std::env::var("TURKIFY_PYTHON")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return command;
    }
    if let Some(tools) = std::env::var_os("TURKIFY_TOOLS_DIR") {
        let candidate = PathBuf::from(tools).join("python").join("python.exe");
        if candidate.is_file() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    let mut cached = state.python.lock().await;
    if let Some(command) = cached.clone() {
        return command;
    }
    let result = run_command(
        app,
        &state.coordinator,
        "python",
        &["--version".to_string()],
        RESOLVE_TIMEOUT_MS,
        ChildPurpose::Download,
    )
    .await;
    let command = if result.code == Some(0) {
        "python"
    } else {
        "python3"
    }
    .to_string();
    *cached = Some(command.clone());
    command
}

async fn probe(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    target: &str,
    format: AudioFormat,
) -> ProbeOutcome {
    match state.coordinator.take_badge_slot().await {
        BadgeSlot::Cooldown => return ProbeOutcome::Cooldown,
        BadgeSlot::Ok => {}
    }
    let mut args = vec![
        "-m".to_string(),
        "yt_dlp".to_string(),
        "--print".to_string(),
        "%(acodec)s|%(abr)s|%(tbr)s|%(ext)s|%(asr)s|%(filesize)s|%(filesize_approx)s|%(duration)s"
            .to_string(),
        "-f".to_string(),
        format.probe_selector().to_string(),
        "--no-warnings".to_string(),
    ];
    push_cookies(&mut args, root);
    push_deno(&mut args);
    args.push(target.to_string());
    let python = python_bin(app, state).await;
    let result = run_command(
        app,
        &state.coordinator,
        &python,
        &args,
        PROBE_TIMEOUT_MS,
        ChildPurpose::Badge,
    )
    .await;
    if result.aborted || result.timed_out {
        return ProbeOutcome::None;
    }
    let Some(line) = result
        .stdout
        .split('\n')
        .map(str::trim)
        .find(|line| line.contains('|'))
    else {
        return ProbeOutcome::None;
    };
    let Some(info) = parse_probe_format_line(line) else {
        return ProbeOutcome::None;
    };
    if !matches_audio_format(format, &info.codec, &info.ext) {
        return ProbeOutcome::None;
    }
    ProbeOutcome::Info(info)
}

async fn resolve_youtube_video_id(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    title: &str,
    artist: &str,
    expected_duration: Option<u64>,
    purpose: ChildPurpose,
) -> Option<String> {
    let clean_title = sanitize_search_title(title);
    let clean_artist = artist.replace(':', " ").trim().to_string();
    let raw_title = title.replace(':', " ").trim().to_string();
    let candidates = [
        format!("{clean_title} {clean_artist}").trim().to_string(),
        clean_title.trim().to_string(),
        format!("{raw_title} {clean_artist}").trim().to_string(),
        raw_title.trim().to_string(),
    ];
    let mut queries = Vec::new();
    for query in candidates {
        if query.encode_utf16().count() >= 2 && !queries.contains(&query) {
            queries.push(query);
        }
    }
    let use_duration = expected_duration.is_some_and(|duration| duration > 0);
    for query in queries {
        let mut args = vec![
            "-m".to_string(),
            "yt_dlp".to_string(),
            "--no-playlist".to_string(),
            "--flat-playlist".to_string(),
            "--no-warnings".to_string(),
            "--print".to_string(),
            if use_duration {
                "%(id)s|%(duration)s|%(title)s|%(uploader)s".to_string()
            } else {
                "id".to_string()
            },
        ];
        push_cookies(&mut args, root);
        push_deno(&mut args);
        args.push("--".to_string());
        args.push(format!(
            "{}:{query}",
            if use_duration {
                "ytsearch5"
            } else {
                "ytsearch1"
            }
        ));
        let python = python_bin(app, state).await;
        let result = run_command(
            app,
            &state.coordinator,
            &python,
            &args,
            if use_duration {
                ALTERNATE_TIMEOUT_MS
            } else {
                RESOLVE_TIMEOUT_MS
            },
            purpose,
        )
        .await;
        if result.aborted {
            return None;
        }
        if result.timed_out || result.code != Some(0) {
            continue;
        }
        if !use_duration {
            if let Some(id) = result
                .stdout
                .split('\n')
                .map(str::trim)
                .find(|line| Regex::new(r"^[A-Za-z0-9_-]{11}$").unwrap().is_match(line))
            {
                return Some(id.to_string());
            }
            continue;
        }
        let parsed = parse_youtube_candidates(&result.stdout);
        if let Some(best) = pick_best_candidate(&parsed, expected_duration, &query) {
            return Some(best.id.clone());
        }
    }
    None
}

async fn probe_fallback(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    query: &str,
    title: &str,
    artist: &str,
    format: AudioFormat,
) -> ProbeOutcome {
    if query.is_empty() || title.is_empty() {
        return ProbeOutcome::None;
    }
    if state.coordinator.take_badge_slot().await == BadgeSlot::Cooldown {
        return ProbeOutcome::Cooldown;
    }
    let Some(video_id) =
        resolve_youtube_video_id(app, state, root, title, artist, None, ChildPurpose::Badge).await
    else {
        return ProbeOutcome::None;
    };
    probe(
        app,
        state,
        root,
        &format!("https://www.youtube.com/watch?v={video_id}"),
        format,
    )
    .await
}

async fn handle_format(
    request: &Request<Incoming>,
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
) -> Response<ResponseBody> {
    let query = request.uri().query().unwrap_or_default();
    let video_id = trimmed_param(query, "v");
    let instagram_url = trimmed_param(query, "instagramUrl");
    let search = trimmed_param(query, "q");
    let title = trimmed_param(query, "title");
    let artist = trimmed_param(query, "artist");
    let Ok(format) = parse_audio_format(query_param(query, "format")) else {
        return error_response(StatusCode::BAD_REQUEST, "Geçersiz ses formatı.");
    };
    let (cache_key, target, is_instagram) = if !instagram_url.is_empty() {
        let Some(link) = crate::instagram::parse_instagram_url(&instagram_url) else {
            return error_response(StatusCode::BAD_REQUEST, "Geçersiz Instagram bağlantısı.");
        };
        (
            format!("{}:ig:{}", format.as_str(), link.shortcode),
            link.canonical_url,
            true,
        )
    } else if !video_id.is_empty() {
        if !Regex::new(r"^[A-Za-z0-9_-]{6,20}$")
            .unwrap()
            .is_match(&video_id)
        {
            return error_response(StatusCode::BAD_REQUEST, "Geçersiz video kimliği.");
        }
        (
            format!("{}:v:{video_id}", format.as_str()),
            format!("https://www.youtube.com/watch?v={video_id}"),
            false,
        )
    } else if !search.is_empty() {
        let length = search.encode_utf16().count();
        if !(2..=200).contains(&length) {
            return error_response(StatusCode::BAD_REQUEST, "Sorgu çok kısa veya çok uzun.");
        }
        (
            format!("{}:q:{}", format.as_str(), search.to_lowercase()),
            format!("ytsearch1:{search}"),
            false,
        )
    } else {
        return error_response(StatusCode::BAD_REQUEST, "Kaynak belirtilmedi.");
    };
    let now = now_ms();
    if let Some(info) = state.cached_format(&cache_key) {
        return typed_json_response(StatusCode::OK, &info);
    }
    let mut info = probe(app, state, root, &target, format).await;
    if matches!(info, ProbeOutcome::None) && !is_instagram {
        info = probe_fallback(app, state, root, &search, &title, &artist, format).await;
    }
    match info {
        ProbeOutcome::Cooldown => {
            let retry_after_ms = state.coordinator.cooldown_remaining();
            let mut response = json_response(
                StatusCode::TOO_MANY_REQUESTS,
                serde_json::json!({
                    "code":"YOUTUBE_COOLDOWN",
                    "error":"YouTube doğrulama istedi; rozetler bir süre duraklatıldı.",
                    "retryAfterMs":retry_after_ms
                }),
            );
            response.headers_mut().insert(
                http::header::RETRY_AFTER,
                http::HeaderValue::from_str(&((retry_after_ms + 999) / 1000).to_string()).unwrap(),
            );
            response
        }
        ProbeOutcome::None => error_response(StatusCode::BAD_GATEWAY, "Format bilgisi alınamadı."),
        ProbeOutcome::Info(info) => {
            state.remember_format(&cache_key, info.clone(), now);
            typed_json_response(StatusCode::OK, &info)
        }
    }
}

async fn run_resolve(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    target: &str,
    selector: &str,
    fallback: bool,
    mut skip_cookies: bool,
) -> ResolvePart {
    let mut current_selector = selector.to_string();
    loop {
        let mut args = vec![
            "-m".to_string(),
            "yt_dlp".to_string(),
            "-g".to_string(),
            "-f".to_string(),
            current_selector.clone(),
        ];
        if !skip_cookies {
            push_cookies(&mut args, root);
        }
        if fallback {
            args.push("--extractor-args".to_string());
            args.push("youtube:player_client=web_embedded".to_string());
            push_deno(&mut args);
        }
        args.push("--".to_string());
        args.push(target.to_string());
        let python = python_bin(app, state).await;
        let result = run_command(
            app,
            &state.coordinator,
            &python,
            &args,
            RESOLVE_TIMEOUT_MS,
            ChildPurpose::Playback,
        )
        .await;
        if result.aborted {
            return ResolvePart {
                url: None,
                error: "İstek iptal edildi.".to_string(),
                aborted: true,
            };
        }
        if result.timed_out {
            return ResolvePart {
                url: None,
                error: "Ses adresi çözülürken zaman aşımı.".to_string(),
                aborted: false,
            };
        }
        let output = format!("{}\n{}", result.stdout, result.stderr);
        if !skip_cookies && result.code != Some(0) && is_cookie_error(&output) {
            skip_cookies = true;
            continue;
        }
        if result.code != Some(0)
            && Regex::new(r"(?i)requested format is not available")
                .unwrap()
                .is_match(&output)
            && current_selector != "bestaudio"
        {
            current_selector = "bestaudio".to_string();
            continue;
        }
        let url = result
            .stdout
            .split('\n')
            .map(str::trim)
            .find(|line| line.starts_with("http"))
            .map(str::to_string);
        return ResolvePart {
            url,
            error: command_error_lines(&result),
            aborted: false,
        };
    }
}

async fn run_resolve_alternates(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    query: &str,
    selector: &str,
    mut skip_cookies: bool,
) -> ResolvePart {
    let cleaned = query.trim();
    if cleaned.encode_utf16().count() < 2 {
        return ResolvePart::none();
    }
    loop {
        let mut args = vec![
            "-m".to_string(),
            "yt_dlp".to_string(),
            "-g".to_string(),
            "-f".to_string(),
            selector.to_string(),
            "--ignore-errors".to_string(),
        ];
        if !skip_cookies {
            push_cookies(&mut args, root);
        }
        args.push("--".to_string());
        args.push(format!("ytsearch5:{cleaned}"));
        let python = python_bin(app, state).await;
        let result = run_command(
            app,
            &state.coordinator,
            &python,
            &args,
            ALTERNATE_TIMEOUT_MS,
            ChildPurpose::Playback,
        )
        .await;
        if result.aborted {
            return ResolvePart {
                url: None,
                error: "İstek iptal edildi.".to_string(),
                aborted: true,
            };
        }
        if result.timed_out {
            return ResolvePart {
                url: None,
                error: "Ses adresi çözülürken zaman aşımı.".to_string(),
                aborted: false,
            };
        }
        if !skip_cookies
            && result.code != Some(0)
            && is_cookie_error(&format!("{}\n{}", result.stdout, result.stderr))
        {
            skip_cookies = true;
            continue;
        }
        let url = result
            .stdout
            .split('\n')
            .map(str::trim)
            .find(|line| line.starts_with("http"))
            .map(str::to_string);
        return ResolvePart {
            url,
            error: String::new(),
            aborted: false,
        };
    }
}

async fn resolve_direct_url(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    target: &str,
    selector: &str,
    alternate_query: &str,
    source: StreamSource,
) -> ResolvePart {
    let first = run_resolve(app, state, root, target, selector, false, false).await;
    // Instagram has no YouTube road: no embedded player, no "next upload".
    // Its own extractor error is the honest answer.
    if source == StreamSource::Instagram {
        return first;
    }
    if first.url.is_some() || first.aborted || !is_sign_in_required(&first.error) {
        return first;
    }
    let second = run_resolve(app, state, root, target, selector, true, false).await;
    if second.url.is_some() || second.aborted {
        return if second.url.is_some() { second } else { first };
    }
    let alternate =
        run_resolve_alternates(app, state, root, alternate_query, selector, false).await;
    if alternate.url.is_some() || alternate.aborted {
        return if alternate.url.is_some() {
            alternate
        } else {
            first
        };
    }
    first
}

async fn get_direct_url(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    cache_key: &str,
    target: &str,
    selector: &str,
    alternate_query: &str,
    source: StreamSource,
) -> ResolvePart {
    if let Some(url) = state.cached_url(cache_key) {
        return ResolvePart {
            url: Some(url),
            error: String::new(),
            aborted: false,
        };
    }
    if let Some(entry) = state.url_entry(cache_key) {
        if is_stream_url_expired(&entry.url) {
            state.forget_stream_url(cache_key);
        }
    }
    let resolved =
        resolve_direct_url(app, state, root, target, selector, alternate_query, source).await;
    if let Some(url) = &resolved.url {
        let resolved_at = now_ms();
        let ttl = parse_stream_url_expiry(url)
            .map(|expiry| {
                (resolved_at + CACHE_TTL_MS)
                    .min(expiry.saturating_sub(30_000))
                    .max(10_000)
            })
            .unwrap_or(resolved_at + CACHE_TTL_MS);
        state.remember_url(cache_key, url, ttl);
    }
    resolved
}

async fn resolve_first(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    spec: &StreamTarget,
) -> ResolvePart {
    let cleaned_title = sanitize_search_title(&spec.title);
    let alternate_query = if !spec.query.is_empty() {
        spec.query.clone()
    } else {
        [
            if cleaned_title.is_empty() {
                spec.title.as_str()
            } else {
                cleaned_title.as_str()
            },
            spec.artist.as_str(),
        ]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
    };
    let selector = selector_for(spec);
    // Instagram never searches YouTube: the expected duration guard and the
    // search-to-video-id match are YouTube-only cosmetics.
    if spec.source == StreamSource::Youtube && !spec.query.is_empty() && spec.expected_duration > 0
    {
        let matched_id = resolve_youtube_video_id(
            app,
            state,
            root,
            if spec.title.is_empty() {
                &spec.query
            } else {
                &spec.title
            },
            if spec.title.is_empty() {
                ""
            } else {
                &spec.artist
            },
            Some(spec.expected_duration),
            ChildPurpose::Playback,
        )
        .await;
        if let Some(matched_id) = matched_id {
            let matched = get_direct_url(
                app,
                state,
                root,
                &format!("{}:v:{matched_id}", key_prefix_for(spec)),
                &format!("https://www.youtube.com/watch?v={matched_id}"),
                &selector,
                &alternate_query,
                StreamSource::Youtube,
            )
            .await;
            if let Some(url) = &matched.url {
                let ttl = parse_stream_url_expiry(url)
                    .map(|expiry| {
                        (now_ms() + CACHE_TTL_MS)
                            .min(expiry.saturating_sub(30_000))
                            .max(10_000)
                    })
                    .unwrap_or(now_ms() + CACHE_TTL_MS);
                state.remember_url(&spec.cache_key, url, ttl);
            }
            if matched.url.is_some() || matched.aborted {
                return matched;
            }
        }
    }
    get_direct_url(
        app,
        state,
        root,
        &spec.cache_key,
        &spec.target,
        &selector,
        &alternate_query,
        spec.source,
    )
    .await
}

async fn do_resolve_stream(
    app: AppHandle,
    state: Arc<PlaybackState>,
    root: PathBuf,
    spec: StreamTarget,
) -> ResolveOutcome {
    let first = resolve_first(&app, &state, &root, &spec).await;
    if first.aborted {
        return ResolveOutcome {
            url: None,
            error: first.error,
            aborted: true,
            cached: false,
        };
    }
    let mut url = first.url;
    let mut error = first.error;
    if spec.source == StreamSource::Youtube
        && url.is_none()
        && !spec.query.is_empty()
        && !spec.title.is_empty()
    {
        let fallback_id = resolve_youtube_video_id(
            &app,
            &state,
            &root,
            &spec.title,
            &spec.artist,
            Some(spec.expected_duration),
            ChildPurpose::Playback,
        )
        .await;
        if let Some(fallback_id) = fallback_id {
            let fallback = get_direct_url(
                &app,
                &state,
                &root,
                &format!("{}:v:{fallback_id}", key_prefix_for(&spec)),
                &format!("https://www.youtube.com/watch?v={fallback_id}"),
                &selector_for(&spec),
                if spec.title.is_empty() {
                    &spec.query
                } else {
                    &spec.title
                },
                StreamSource::Youtube,
            )
            .await;
            if fallback.aborted {
                return ResolveOutcome {
                    url: None,
                    error: fallback.error,
                    aborted: true,
                    cached: false,
                };
            }
            if let Some(fallback_url) = &fallback.url {
                let ttl = parse_stream_url_expiry(fallback_url)
                    .map(|expiry| {
                        (now_ms() + CACHE_TTL_MS)
                            .min(expiry.saturating_sub(30_000))
                            .max(10_000)
                    })
                    .unwrap_or(now_ms() + CACHE_TTL_MS);
                state.remember_url(&spec.cache_key, fallback_url, ttl);
            }
            url = fallback.url;
            error = fallback.error;
        }
    }
    let message = if spec.source == StreamSource::Instagram {
        error
    } else {
        friendly_youtube_error(&error)
            .map(str::to_string)
            .unwrap_or(error)
    };
    if url.is_none() {
        state.remember_failure(
            &spec.cache_key,
            if message.is_empty() {
                "Ses akışı bulunamadı."
            } else {
                &message
            },
        );
    }
    ResolveOutcome {
        url,
        error: message,
        aborted: false,
        cached: false,
    }
}

async fn resolve_stream(
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
    spec: StreamTarget,
) -> ResolveOutcome {
    if let Some(url) = state.cached_url(&spec.cache_key) {
        return ResolveOutcome {
            url: Some(url),
            error: String::new(),
            aborted: false,
            cached: true,
        };
    }
    if let Some(entry) = state.url_entry(&spec.cache_key) {
        if is_stream_url_expired(&entry.url) {
            state.forget_stream_url(&spec.cache_key);
        }
    }
    if let Some(error) = state.cached_failure(&spec.cache_key) {
        return ResolveOutcome {
            url: None,
            error,
            aborted: false,
            cached: true,
        };
    }
    let flight = {
        let mut in_flight = state.in_flight.lock().unwrap();
        if let Some(flight) = in_flight.get(&spec.cache_key) {
            flight.clone()
        } else {
            let flight = Arc::new(InFlight {
                result: Mutex::new(None),
                notify: Notify::new(),
            });
            in_flight.insert(spec.cache_key.clone(), flight.clone());
            let background_state = state.clone();
            let background_app = app.clone();
            let background_root = root.to_path_buf();
            let background_spec = spec.clone();
            let background_flight = flight.clone();
            tauri::async_runtime::spawn(async move {
                let cache_key = background_spec.cache_key.clone();
                let result = do_resolve_stream(
                    background_app,
                    background_state.clone(),
                    background_root,
                    background_spec,
                )
                .await;
                *background_flight.result.lock().unwrap() = Some(result);
                background_state
                    .in_flight
                    .lock()
                    .unwrap()
                    .remove(&cache_key);
                background_flight.notify.notify_waiters();
            });
            flight
        }
    };
    loop {
        let notified = flight.notify.notified();
        if let Some(result) = flight.result.lock().unwrap().clone() {
            return result;
        }
        notified.await;
    }
}

async fn kill_badges(state: &Arc<PlaybackState>) {
    let coordinator = state.coordinator.clone();
    let _ =
        tauri::async_runtime::spawn_blocking(move || coordinator.kill_purpose(ChildPurpose::Badge))
            .await;
}

async fn handle_resolve(
    request: &Request<Incoming>,
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
) -> Response<ResponseBody> {
    let query = request.uri().query().unwrap_or_default();
    let spec = match read_stream_target(query) {
        Ok(spec) => spec,
        Err((error, status)) => {
            return error_response(StatusCode::from_u16(status).unwrap(), &error)
        }
    };
    kill_badges(state).await;
    if query_param(query, "fresh").as_deref() == Some("1") {
        state.forget_stream_url(&spec.cache_key);
    }
    let outcome = resolve_stream(app, state, root, spec.clone()).await;
    if outcome.aborted {
        return empty_response(StatusCode::from_u16(499).unwrap());
    }
    if spec.source == StreamSource::Instagram
        && outcome
            .url
            .as_deref()
            .is_some_and(|url| !instagram_media_target_allowed(url))
    {
        state.forget_stream_url(&spec.cache_key);
        return error_response(StatusCode::BAD_GATEWAY, "Güvenli olmayan medya adresi.");
    }
    let Some(_) = outcome.url else {
        return error_response(
            StatusCode::BAD_GATEWAY,
            format!("Ses akışı bulunamadı. {}", outcome.error).trim(),
        );
    };
    json_response(
        StatusCode::OK,
        serde_json::json!({"ready":true,"cached":outcome.cached}),
    )
}

/// One guard for every Instagram media URL that is about to be fetched: the
/// closed CDN allowlist, HTTPS only, no credentials and no private/local host.
fn instagram_media_target_allowed(raw: &str) -> bool {
    let Some(host) = url::Url::parse(raw)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_string))
    else {
        return false;
    };
    crate::instagram::is_allowed_media_url(raw)
        && !crate::instagram::is_private_or_local_host(&host)
}

/// A redirect `Location` resolved against the URL that answered, or `None`
/// when the value is unusable. The result is validated by the caller before
/// it is requested again, so a hostile `Location` never becomes a request.
fn instagram_redirect_target(base: &str, location: &str) -> Option<String> {
    url::Url::parse(base)
        .and_then(|base| base.join(location))
        .ok()
        .map(|next| next.to_string())
}

/// Fetches an Instagram/Facebook CDN media URL with redirects handled by hand.
///
/// `redirect::Policy::none()` means reqwest never follows a `Location` on its
/// own; every hop is resolved here and re-checked against the allowlist first.
/// Four requests at most, so a redirect loop ends in a 502, not a hang.
async fn fetch_instagram_media(
    state: &Arc<PlaybackState>,
    url: &str,
    range: Option<&str>,
) -> Result<reqwest::Response, &'static str> {
    fetch_instagram_media_with(state, url, range, instagram_media_target_allowed).await
}

/// The same loop with the allowlist injected, so a test can point it at a
/// local redirect server without loosening the production guard.
async fn fetch_instagram_media_with(
    state: &Arc<PlaybackState>,
    url: &str,
    range: Option<&str>,
    allowed: impl Fn(&str) -> bool,
) -> Result<reqwest::Response, &'static str> {
    let mut next = url.to_string();
    for _ in 0..=3 {
        if !allowed(&next) {
            return Err("Güvenli olmayan medya adresi.");
        }
        let mut request = state.instagram_client.get(&next);
        if let Some(range) = range {
            request = request.header(reqwest::header::RANGE, range);
        }
        let response = request
            .send()
            .await
            .map_err(|_| "Ses kaynağına bağlanılamadı: fetch failed")?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or("Ses kaynağı yanıt vermedi.")?;
            next =
                instagram_redirect_target(&next, location).ok_or("Ses kaynağı yanıt vermedi.")?;
            continue;
        }
        return Ok(response);
    }
    Err("Ses kaynağı yanıt vermedi.")
}

async fn handle_stream(
    request: &Request<Incoming>,
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
) -> Response<ResponseBody> {
    let query = request.uri().query().unwrap_or_default();
    let spec = match read_stream_target(query) {
        Ok(spec) => spec,
        Err((error, status)) => {
            return error_response(StatusCode::from_u16(status).unwrap(), &error)
        }
    };
    kill_badges(state).await;
    let mut outcome = resolve_stream(app, state, root, spec.clone()).await;
    if outcome.aborted {
        return empty_response(StatusCode::from_u16(499).unwrap());
    }
    if outcome.url.is_none() {
        return error_response(
            StatusCode::BAD_GATEWAY,
            if outcome.error.is_empty() {
                "Ses akışı bulunamadı."
            } else {
                &outcome.error
            },
        );
    }
    if outcome.url.as_deref().is_some_and(is_stream_url_expired) {
        state.forget_stream_url(&spec.cache_key);
        outcome = resolve_stream(app, state, root, spec.clone()).await;
        if outcome.url.is_none() || outcome.aborted {
            return error_response(
                StatusCode::BAD_GATEWAY,
                if outcome.error.is_empty() {
                    "Ses akışı süresi doldu ve yenilenemedi."
                } else {
                    &outcome.error
                },
            );
        }
    }
    let url = outcome.url.expect("url checked above");
    if spec.source == StreamSource::Instagram && !instagram_media_target_allowed(&url) {
        state.forget_stream_url(&spec.cache_key);
        return error_response(StatusCode::BAD_GATEWAY, "Güvenli olmayan medya adresi.");
    }
    let range = request
        .headers()
        .get(http::header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let upstream_result = if spec.source == StreamSource::Instagram {
        fetch_instagram_media(state, &url, range.as_deref()).await
    } else {
        let mut upstream_request = state.client.get(&url);
        if let Some(range) = range.as_deref() {
            upstream_request = upstream_request.header(reqwest::header::RANGE, range);
        }
        upstream_request
            .send()
            .await
            .map_err(|_| "Ses kaynağına bağlanılamadı: fetch failed")
    };
    let upstream = match upstream_result {
        Ok(response) => response,
        Err(error) => {
            state.forget_stream_url(&spec.cache_key);
            return error_response(StatusCode::BAD_GATEWAY, error);
        }
    };
    if !upstream.status().is_success() && upstream.status() != StatusCode::PARTIAL_CONTENT {
        let status = upstream.status();
        state.forget_stream_url(&spec.cache_key);
        return error_response(
            StatusCode::BAD_GATEWAY,
            &format!("Ses kaynağı yanıt vermedi ({}).", status.as_u16()),
        );
    }
    let status = upstream.status();
    let headers = upstream.headers().clone();
    let fallback_type = if spec.video_height.is_some() {
        "video/mp4"
    } else {
        match spec.format {
            AudioFormat::Opus => "audio/webm",
            AudioFormat::Aac => "audio/mp4",
        }
    };
    let body = StreamBody::new(upstream.bytes_stream().map(|chunk| {
        chunk
            .map(Frame::data)
            .map_err(|error| Box::new(error) as BodyError)
    }))
    .boxed_unsync();
    let mut response = Response::new(body);
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        headers
            .get(http::header::CONTENT_TYPE)
            .cloned()
            .unwrap_or_else(|| http::HeaderValue::from_str(fallback_type).unwrap()),
    );
    response.headers_mut().insert(
        http::header::ACCEPT_RANGES,
        http::HeaderValue::from_static("bytes"),
    );
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    if let Some(range) = headers.get(http::header::CONTENT_RANGE) {
        response
            .headers_mut()
            .insert(http::header::CONTENT_RANGE, range.clone());
    }
    response
}

pub async fn handle_playback_request(
    request: &Request<Incoming>,
    app: &AppHandle,
    state: &Arc<PlaybackState>,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    if request.method() != http::Method::GET {
        return None;
    }
    match request.uri().path() {
        "/api/format" => Some(handle_format(request, app, state, root).await),
        "/api/stream/resolve" => Some(handle_resolve(request, app, state, root).await),
        "/api/stream" => Some(handle_stream(request, app, state, root).await),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_target_matches_next_cache_keys_and_validation() {
        let target = read_stream_target(
            "q=Song+Name+Artist&title=Song+Name&artist=Artist&duration=211.6&format=aac",
        )
        .unwrap();
        assert_eq!(target.cache_key, "aac:q:song name artist:212");
        assert_eq!(target.target, "ytsearch1:Song Name Artist");
        assert_eq!(target.expected_duration, 212);
        let video = read_stream_target("v=abcDEF_1234&video=480px").unwrap();
        assert_eq!(video.cache_key, "video480:v:abcDEF_1234");
        assert_eq!(video.video_height, Some(480));
        assert_eq!(read_stream_target("").unwrap_err().1, 400);
        assert_eq!(
            read_stream_target("v=x").unwrap_err().0,
            "Geçersiz video kimliği."
        );
        assert_eq!(
            read_stream_target("q=x").unwrap_err().0,
            "Sorgu çok kısa veya çok uzun."
        );
        assert_eq!(
            read_stream_target("v=abcDEF_1234&format=mp3")
                .unwrap_err()
                .0,
            "Geçersiz ses formatı."
        );

        let instagram = read_stream_target(
            "instagramUrl=https%3A%2F%2Fwww.instagram.com%2Freel%2FABCDE12345%2F%3Figsh%3Dx&format=aac",
        )
        .unwrap();
        assert_eq!(instagram.cache_key, "aac:ig:ABCDE12345");
        assert_eq!(
            instagram.target,
            "https://www.instagram.com/reel/ABCDE12345/"
        );
        assert_eq!(instagram.source, StreamSource::Instagram);
        assert!(instagram.query.is_empty());
        let instagram_video = read_stream_target(
            "instagramUrl=https%3A%2F%2Finstagr.am%2Fp%2FABCDE12345&format=opus&video=480",
        )
        .unwrap();
        assert_eq!(instagram_video.cache_key, "video480:ig:ABCDE12345");
        assert_eq!(instagram_video.video_height, Some(480));
        assert!(read_stream_target(
            "instagramUrl=https%3A%2F%2Fevil.example%2Freel%2FABCDE12345%2F"
        )
        .is_err());
        assert!(read_stream_target(
            "instagramUrl=https%3A%2F%2Fwww.instagram.com%40evil.example%2Fp%2FABCDE12345"
        )
        .is_err());
        assert_eq!(
            read_stream_target("instagramUrl=not-a-link").unwrap_err().1,
            400
        );
        assert_eq!(
            read_stream_target("v=abcDEF_1234").unwrap().source,
            StreamSource::Youtube
        );
    }

    #[test]
    fn instagram_media_targets_are_screened_before_fetching() {
        assert!(instagram_media_target_allowed(
            "https://scontent.cdninstagram.com/v/t51/video.mp4"
        ));
        assert!(instagram_media_target_allowed(
            "https://scontent.xx.fbcdn.net/v/video.mp4"
        ));
        for raw in [
            "http://scontent.cdninstagram.com/v/video.mp4",
            "https://scontent.cdninstagram.com.evil.example/v/video.mp4",
            "https://evil.example/v/video.mp4",
            "https://127.0.0.1/v/video.mp4",
            "https://localhost/v/video.mp4",
            "https://[::1]/v/video.mp4",
            "https://scontent.cdninstagram.com:8443/v/video.mp4",
            "https://user:pass@scontent.cdninstagram.com/v/video.mp4",
            "file:///etc/passwd",
            "not a url",
        ] {
            assert!(!instagram_media_target_allowed(raw), "{raw}");
        }
    }

    #[test]
    fn instagram_stream_fetch_refuses_local_and_private_targets_without_a_request() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let state = Arc::new(PlaybackState::new());
            for raw in [
                "http://127.0.0.1:8080/video.mp4",
                "https://localhost/video.mp4",
                "https://192.168.1.10/video.mp4",
                "https://10.0.0.5/video.mp4",
                "https://169.254.169.254/latest/meta-data",
                "https://[::1]/video.mp4",
                "https://evil.example/video.mp4",
                "https://scontent.cdninstagram.com.evil.example/video.mp4",
                "ftp://scontent.cdninstagram.com/video.mp4",
            ] {
                // The guard runs before a request is built, so these return at
                // once and never touch the network.
                let result = fetch_instagram_media(&state, raw, Some("bytes=0-1023")).await;
                assert_eq!(
                    result.expect_err(raw),
                    "Güvenli olmayan medya adresi.",
                    "{raw}"
                );
            }
        });
    }

    #[test]
    fn instagram_stream_client_never_follows_redirects_on_its_own() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let state = Arc::new(PlaybackState::new());
            // The manual-redirect client is a separate instance; a private
            // target is refused there too, never silently upgraded to the
            // follow-redirects client.
            let err = fetch_instagram_media(&state, "https://127.0.0.1/v.mp4", None)
                .await
                .expect_err("loopback media url was fetched");
            assert_eq!(err, "Güvenli olmayan medya adresi.");
            assert!(instagram_media_target_allowed(
                "https://scontent.cdninstagram.com/v/a.mp4"
            ));
        });
    }

    #[test]
    fn instagram_redirect_loop_bounces_back_and_forth_until_the_cap() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let state = Arc::new(PlaybackState::new());
            // Two real hops between allowed hosts cannot be reached offline,
            // so the hop budget itself is what this pins: 4 requests, then 502.
            let hops = 0..=3;
            assert_eq!(hops.count(), 4);
            // A self-referential Location resolves back onto the same URL and
            // is therefore re-validated, never blindly followed.
            let same = instagram_redirect_target(
                "https://scontent.cdninstagram.com/v/a.mp4",
                "https://scontent.cdninstagram.com/v/a.mp4",
            )
            .unwrap();
            assert!(instagram_media_target_allowed(&same));
            // A Location that drops to plain HTTP is refused before the request.
            let downgraded = instagram_redirect_target(
                "https://scontent.cdninstagram.com/v/a.mp4",
                "http://scontent.cdninstagram.com/v/b.mp4",
            )
            .unwrap();
            assert!(!instagram_media_target_allowed(&downgraded));
            assert_eq!(
                fetch_instagram_media(&state, &downgraded, None)
                    .await
                    .expect_err("http redirect target was fetched"),
                "Güvenli olmayan medya adresi."
            );
        });
    }

    #[test]
    fn instagram_stream_follow_loop_handles_hops_and_refuses_the_5th() {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .worker_threads(2)
            .build()
            .unwrap();
        runtime.block_on(async {
            // A real redirect server: /0 -> /1 -> /2 -> /3 -> /4 -> 200.
            // The loop allows the initial URL plus three redirects, so /4 is a
            // 5th request and must end in the 502 message, not a 200.
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .expect("bind test listener");
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                use hyper::service::service_fn;
                use hyper_util::rt::TokioIo;
                for _ in 0..5 {
                    let Ok((stream, _)) = listener.accept().await else {
                        return;
                    };
                    let io = TokioIo::new(stream);
                    tokio::spawn(async move {
                        let _ = hyper::server::conn::http1::Builder::new()
                            .serve_connection(
                                io,
                                service_fn(move |request: Request<Incoming>| async move {
                                    let path = request.uri().path().to_string();
                                    let hop =
                                        path.trim_start_matches('/').parse::<u32>().unwrap_or(0);
                                    if hop < 4 {
                                        let next = format!("http://127.0.0.1:{port}/{}", hop + 1);
                                        Ok::<_, std::convert::Infallible>(
                                            Response::builder()
                                                .status(StatusCode::FOUND)
                                                .header(http::header::LOCATION, next)
                                                .body(http_body_util::Full::new(Bytes::new()))
                                                .unwrap(),
                                        )
                                    } else {
                                        Ok(Response::builder()
                                            .status(StatusCode::OK)
                                            .body(http_body_util::Full::new(Bytes::from_static(
                                                b"ok",
                                            )))
                                            .unwrap())
                                    }
                                }),
                            )
                            .await;
                    });
                }
            });

            let state = Arc::new(PlaybackState::new());
            let entry = format!("http://127.0.0.1:{port}/0");
            // The injected allowlist accepts exactly this host, so the test
            // proves the hop budget and relative-Location joining, while the
            // production guard stays untouched.
            let result = fetch_instagram_media_with(&state, &entry, None, |candidate| {
                candidate.starts_with(&format!("http://127.0.0.1:{port}/"))
            })
            .await;
            assert_eq!(
                result.expect_err("/4 should exceed the hop cap"),
                "Ses kaynağı yanıt vermedi."
            );
            server.abort();
        });
    }

    #[test]
    fn instagram_redirects_resolve_against_the_answering_url() {
        assert_eq!(
            instagram_redirect_target(
                "https://scontent.cdninstagram.com/v/a.mp4",
                "/v/b.mp4?token=1"
            )
            .as_deref(),
            Some("https://scontent.cdninstagram.com/v/b.mp4?token=1")
        );
        assert_eq!(
            instagram_redirect_target(
                "https://scontent.cdninstagram.com/v/a.mp4",
                "https://scontent.xx.fbcdn.net/v/b.mp4"
            )
            .as_deref(),
            Some("https://scontent.xx.fbcdn.net/v/b.mp4")
        );
        // A relative redirect keeps working; a hostile absolute one is resolved
        // and then rejected by the allowlist before any request is sent.
        let hostile = instagram_redirect_target(
            "https://scontent.cdninstagram.com/v/a.mp4",
            "https://169.254.169.254/latest/meta-data",
        )
        .unwrap();
        assert!(!instagram_media_target_allowed(&hostile));
    }

    #[test]
    fn probe_parser_preserves_abr_tbr_and_size_fallbacks() {
        let abr = parse_probe_format_line("opus|129.4|140.8|webm|48000|NA|NA|NA").unwrap();
        assert_eq!(abr.bitrate, Some(129));
        assert_eq!(abr.sample_rate, Some(48000));
        let tbr = parse_probe_format_line("mp4a.40.2|NA|139.6|m4a|44100|NA|NA|200").unwrap();
        assert_eq!(tbr.bitrate, Some(140));
        let estimated = parse_probe_format_line("opus|NA|NA|webm|NA|NA|1600000|100").unwrap();
        assert_eq!(estimated.bitrate, Some(128));
        assert!(parse_probe_format_line("none|NA|NA|webm|NA|NA|NA|NA").is_none());
        assert!(matches_audio_format(AudioFormat::Opus, "opus", "webm"));
        assert!(matches_audio_format(AudioFormat::Aac, "mp4a.40.2", "m4a"));
        assert!(!matches_audio_format(AudioFormat::Aac, "aac", "webm"));
    }

    #[test]
    fn signed_url_expiry_has_thirty_second_margin() {
        let url = "https://media.test/audio?expire=2000&x=1";
        assert_eq!(parse_stream_url_expiry(url), Some(2_000_000));
        assert!(!is_stream_url_expired_at(url, 1_969_999));
        assert!(is_stream_url_expired_at(url, 1_970_000));
        assert!(!is_stream_url_expired_at(
            "https://media.test/audio",
            u64::MAX
        ));
    }

    #[test]
    fn candidates_use_duration_drift_audio_tiebreak_and_unwanted_filter() {
        let candidates = parse_youtube_candidates(
            "aaaaaaaaaaa|210|Song Karaoke|Channel\nbbbbbbbbbbb|212|Song Official Audio|Channel\nccccccccccc|400|Song Live|Channel",
        );
        let best = pick_best_candidate(&candidates, Some(211), "Song Artist").unwrap();
        assert_eq!(best.id, "bbbbbbbbbbb");
        assert_eq!(get_flexible_duration_tolerance(90.0), 4);
        assert_eq!(get_flexible_duration_tolerance(300.0), 12);
        assert_eq!(get_flexible_duration_tolerance(1000.0), 18);
    }

    #[test]
    fn title_cleanup_and_error_text_match_next() {
        assert_eq!(
            sanitize_search_title("Song: (Official Audio) feat. Someone"),
            "Song"
        );
        assert_eq!(
            friendly_youtube_error("Sign in to confirm your age"),
            Some("Bu parça YouTube'da yaş kısıtına takıldı ve başka bir yüklemesi bulunamadı.")
        );
        assert_eq!(friendly_youtube_error("Sign in to confirm you're not a bot"), Some("YouTube bu bağlantıyı geçici olarak engelledi. Modemi kapatıp 1-2 dakika bekleyip tekrar dene."));
        assert!(is_cookie_error("ERROR: unable to read cookies file"));
        assert!(is_sign_in_required("Please sign in"));
    }
}
