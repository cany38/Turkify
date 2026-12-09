use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use regex::Regex;
use serde_json::json;
use tauri::AppHandle;
use tokio::sync::{watch, Mutex as AsyncMutex};

use crate::download_coordinator::DownloadCoordinator;
use crate::playback_api::{
    is_age_restricted, is_sign_in_required, is_stream_url_expired, parse_stream_url_expiry,
    AudioFormat,
};
use crate::process_api::{run_cancellable_command, ChildPurpose, CommandResult};
use crate::remote_error::now_ms;

pub const AUDIO_EXTENSIONS: &[&str] = &[
    ".m4a", ".mp3", ".opus", ".webm", ".ogg", ".oga", ".aac", ".flac",
];
pub const VIDEO_EXTENSIONS: &[&str] = &[".mp4", ".webm", ".mkv", ".mov", ".m4v"];
pub const YOUTUBE_RATE_LIMITED: &str = "YOUTUBE_RATE_LIMITED";

pub fn sanitize_download_file_name(value: &str, max_length: usize) -> String {
    if value.is_empty() {
        return "parca".into();
    }
    let forbidden = Regex::new(r#"[\x00-\x1F\x7F\\/:*?"<>|]+"#).unwrap();
    let zero_width = Regex::new("[\u{200B}-\u{200D}\u{FEFF}]").unwrap();
    let spaces = Regex::new(r"\s+").unwrap();
    let cleaned = zero_width.replace_all(value, "");
    let cleaned = forbidden.replace_all(&cleaned, " ");
    let cleaned = spaces.replace_all(&cleaned, " ");
    let cleaned = cleaned
        .trim()
        .trim_matches(|c| c == '.' || c == ' ')
        .to_string();
    if cleaned.is_empty() {
        return "parca".into();
    }
    if cleaned.chars().count() <= max_length {
        return escape_reserved_device_name(&cleaned);
    }
    let truncated = cleaned.chars().take(max_length).collect::<String>();
    let sliced = match truncated.rfind(' ') {
        Some(index) if index > 20 => truncated[..index].to_string(),
        _ => truncated,
    };
    let sliced = sliced
        .trim()
        .trim_matches(|c| c == '.' || c == ' ')
        .to_string();
    escape_reserved_device_name(if sliced.is_empty() { "parca" } else { &sliced })
}

fn escape_reserved_device_name(stem: &str) -> String {
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    let base = stem
        .split('.')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if RESERVED.contains(&base.as_str()) {
        format!("_{stem}")
    } else {
        stem.to_string()
    }
}

pub fn truncate_code_points(value: &str, maximum: usize) -> String {
    value.chars().take(maximum).collect()
}

pub(crate) fn unique_target_name(dir: &Path, desired: &str) -> String {
    let path = Path::new(desired);
    let extension = path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    let stem = &desired[..desired.len() - extension.len()];
    let mut candidate = desired.to_string();
    for index in 2..=500 {
        if !dir.join(&candidate).exists() {
            return candidate;
        }
        candidate = format!("{stem} ({index}){extension}");
    }
    format!("{stem} ({}){extension}", now_ms())
}

pub fn move_claiming_name(source: &Path, dir: &Path, desired: &str) -> io::Result<String> {
    if fs::metadata(source)?.len() == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Kaynak dosya boş veya geçersiz: {}", source.display()),
        ));
    }
    for _ in 0..64 {
        let name = unique_target_name(dir, desired);
        let target = dir.join(&name);
        match fs::hard_link(source, &target) {
            Ok(()) => {
                if fs::metadata(&target)?.len() == 0 {
                    let _ = fs::remove_file(&target);
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Hedef dosya boş oluşturuldu",
                    ));
                }
                let _ = fs::remove_file(source);
                return Ok(name);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error)
                if error.kind() == io::ErrorKind::PermissionDenied
                    || matches!(error.raw_os_error(), Some(17 | 18 | 45 | 95)) =>
            {
                match (|| -> io::Result<()> {
                    let mut input = fs::File::open(source)?;
                    let mut output = fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&target)?;
                    io::copy(&mut input, &mut output)?;
                    if output.metadata()?.len() == 0 {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "Hedef dosya boş oluşturuldu",
                        ));
                    }
                    Ok(())
                })() {
                    Ok(()) => {
                        let _ = fs::remove_file(source);
                        return Ok(name);
                    }
                    Err(copy_error) if copy_error.kind() == io::ErrorKind::AlreadyExists => {
                        continue
                    }
                    Err(copy_error) => {
                        let _ = fs::remove_file(&target);
                        return Err(copy_error);
                    }
                }
            }
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        format!("Dosya adı ayrılamadı: {desired}"),
    ))
}

pub fn write_file_claiming_name(dir: &Path, desired: &str, data: &[u8]) -> io::Result<String> {
    if data.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Yazılacak veri boş: {desired}"),
        ));
    }
    for _ in 0..64 {
        let name = unique_target_name(dir, desired);
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dir.join(&name))
        {
            Ok(mut file) => {
                if let Err(error) = io::Write::write_all(&mut file, data) {
                    drop(file);
                    let _ = fs::remove_file(dir.join(&name));
                    return Err(error);
                }
                return Ok(name);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        format!("Dosya adı ayrılamadı: {desired}"),
    ))
}

pub fn encode_uri_component(value: &str) -> String {
    let mut output = String::new();
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(byte) {
            output.push(*byte as char);
        } else {
            output.push_str(&format!("%{byte:02X}"));
        }
    }
    output
}

pub fn build_content_disposition(file_name: &str) -> String {
    let cleaned = file_name.replace('"', "");
    let ascii = cleaned
        .chars()
        .map(|character| {
            if ('\u{20}'..='\u{7e}').contains(&character) {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    let ascii = ascii.trim();
    let ascii = if ascii.is_empty() { "parca" } else { ascii };
    let encoded = encode_uri_component(&cleaned)
        .chars()
        .map(|character| {
            if "()*!'".contains(character) {
                format!("%{:02X}", character as u32)
            } else {
                character.to_string()
            }
        })
        .collect::<String>();
    format!("inline; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

pub fn decode_html_entities(value: &str) -> String {
    let pattern = Regex::new(r"(?i)&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));").unwrap();
    pattern
        .replace_all(value, |captures: &regex::Captures| {
            let original = captures.get(0).unwrap().as_str().to_string();
            let code = captures
                .get(1)
                .and_then(|value| value.as_str().parse::<u32>().ok())
                .or_else(|| {
                    captures
                        .get(2)
                        .and_then(|value| u32::from_str_radix(value.as_str(), 16).ok())
                });
            if let Some(code) = code {
                return char::from_u32(code)
                    .filter(|_| !(0xD800..=0xDFFF).contains(&code))
                    .map(|c| c.to_string())
                    .unwrap_or(original);
            }
            let named = captures
                .get(3)
                .map(|value| value.as_str().to_lowercase())
                .unwrap_or_default();
            match named.as_str() {
                "quot" => "\"".into(),
                "apos" => "'".into(),
                "lt" => "<".into(),
                "gt" => ">".into(),
                "nbsp" => " ".into(),
                "amp" => "&".into(),
                _ => original,
            }
        })
        .into_owned()
}

pub fn content_type_for_ext(extension: &str) -> &'static str {
    match extension.to_lowercase().as_str() {
        ".m4a" => "audio/mp4",
        ".mp3" => "audio/mpeg",
        ".opus" | ".ogg" | ".oga" => "audio/ogg",
        ".webm" => "audio/webm",
        ".aac" => "audio/aac",
        ".flac" => "audio/flac",
        ".mp4" => "video/mp4",
        ".m4v" => "video/x-m4v",
        ".mkv" => "video/x-matroska",
        ".mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

pub fn find_first_media(dir: &Path, video_only: bool) -> Option<PathBuf> {
    let entries = fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .collect::<Vec<_>>();
    let audio = AUDIO_EXTENSIONS
        .iter()
        .chain(VIDEO_EXTENSIONS.iter())
        .copied()
        .collect::<Vec<_>>();
    let order = if video_only {
        VIDEO_EXTENSIONS
    } else {
        audio.as_slice()
    };
    for extension in order {
        for entry in &entries {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if entry.file_type().ok()?.is_file()
                && name.ends_with(extension)
                && !Regex::new(r"(?i)\.f\d+\.[a-z0-9]+$").unwrap().is_match(&name)
            {
                return Some(entry.path());
            }
        }
    }
    for entry in entries {
        if entry.file_type().ok()?.is_dir() {
            if let Some(found) = find_first_media(&entry.path(), video_only) {
                return Some(found);
            }
        }
    }
    None
}

pub fn remove_dir_with_retry(dir: &Path) {
    for attempt in 0..5 {
        if !dir.exists() {
            return;
        }
        match fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(error) if attempt < 4 && error.kind() == io::ErrorKind::PermissionDenied => {
                std::thread::sleep(Duration::from_millis(150));
            }
            Err(_) => return,
        }
    }
}

pub struct CoverAsset {
    pub data: Vec<u8>,
    pub extension: String,
}

fn allowed_cover_host(host: &str) -> bool {
    const HOSTS: &[&str] = &[
        "i.scdn.co",
        "scdn.co",
        "i.ytimg.com",
        "ytimg.com",
        "ggpht.com",
        "googleusercontent.com",
    ];
    let host = host.to_lowercase();
    HOSTS
        .iter()
        .any(|base| host == *base || host.ends_with(&format!(".{base}")))
}

pub async fn fetch_cover_asset(client: &reqwest::Client, cover_url: &str) -> Option<CoverAsset> {
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut next = url::Url::parse(cover_url).ok()?;
        for _ in 0..=3 {
            if next.scheme() != "https" || !allowed_cover_host(next.host_str()?) {
                return None;
            }
            let response = client.get(next.clone()).send().await.ok()?;
            if response.status().is_redirection() {
                let location = response
                    .headers()
                    .get(reqwest::header::LOCATION)?
                    .to_str()
                    .ok()?;
                next = next.join(location).ok()?;
                continue;
            }
            if !response.status().is_success() {
                return None;
            }
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_lowercase();
            if !content_type.starts_with("image/") {
                return None;
            }
            let data = response.bytes().await.ok()?.to_vec();
            if !(512..=5 * 1024 * 1024).contains(&data.len()) {
                return None;
            }
            let extension = if content_type.contains("png") {
                ".png"
            } else if content_type.contains("webp") {
                ".webp"
            } else {
                ".jpg"
            };
            return Some(CoverAsset {
                data,
                extension: extension.into(),
            });
        }
        None
    })
    .await
    .ok()
    .flatten()
}

pub struct InspectedAudio {
    pub codec: String,
    pub ext: String,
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

pub fn bundled_ffmpeg_dir() -> Option<PathBuf> {
    let tools_ffmpeg = std::env::var_os("TURKIFY_TOOLS_DIR")
        .map(PathBuf::from)
        .map(|tools| tools.join("ffmpeg"))
        .filter(|dir| dir.join("ffmpeg.exe").is_file());
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default();
    tools_ffmpeg.or_else(|| {
        home.join(".spotdl")
            .join("ffmpeg.exe")
            .is_file()
            .then_some(home.join(".spotdl"))
    })
}

const SNIFF_BYTES: u64 = 4 * 1024 * 1024;

fn sniff_audio(path: &Path) -> Option<InspectedAudio> {
    use std::io::Read;
    let mut bytes = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(SNIFF_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    let has = |needle: &[u8]| bytes.windows(needle.len()).any(|window| window == needle);
    let codec = if bytes.len() > 12 && &bytes[4..8] == b"ftyp" {
        if !has(b"moov") {
            return None;
        }
        if has(b"mp4a") {
            "aac"
        } else if has(b"Opus") {
            "opus"
        } else {
            return None;
        }
    } else if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        if has(b"A_OPUS") {
            "opus"
        } else {
            return None;
        }
    } else if bytes.starts_with(b"OggS") && has(b"OpusHead") {
        "opus"
    } else {
        return None;
    };
    let ext = path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    Some(InspectedAudio {
        codec: codec.into(),
        ext,
    })
}

pub async fn inspect_audio_file(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    file_path: &Path,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<InspectedAudio, String> {
    if let Some(inspected) = sniff_audio(file_path) {
        return Ok(inspected);
    }
    let args = vec![
        "-hide_banner".into(),
        "-i".into(),
        file_path.to_string_lossy().into_owned(),
        "-map".into(),
        "0:a:0".into(),
        "-t".into(),
        "0.1".into(),
        "-f".into(),
        "null".into(),
        if cfg!(windows) {
            "NUL".into()
        } else {
            "/dev/null".into()
        },
    ];
    let result = run_cancellable_command(
        app,
        coordinator,
        &ffmpeg_command(),
        &args,
        20_000,
        ChildPurpose::Download,
        cancel,
        None,
    )
    .await;
    let ext = file_path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    inspected_audio_from_ffmpeg(&result, ext)
}

fn inspected_audio_from_ffmpeg(
    result: &CommandResult,
    ext: String,
) -> Result<InspectedAudio, String> {
    if result.timed_out {
        return Err("audio validation failed: ffmpeg timed out".into());
    }
    if result.code != Some(0) {
        // A missing binary may still use the extension's nominal codec. Every
        // other failure (non-zero exit, signal) must fail closed: a corrupt or
        // uninspected file is not proof that it matches the selected format.
        let missing_binary = result.code == Some(1)
            && Regex::new(r"(?i)no such file|cannot find the file|os error 2|enoent")
                .unwrap()
                .is_match(&result.stderr);
        if !missing_binary {
            return Err("audio validation failed".into());
        }
        let codec = match ext.as_str() {
            ".m4a" | ".aac" => Some("aac".into()),
            ".mp3" => Some("mp3".into()),
            ".flac" => Some("flac".into()),
            ".wav" => Some("pcm_s16le".into()),
            ".ogg" | ".oga" => Some("vorbis".into()),
            ".opus" | ".webm" => Some("opus".into()),
            _ => None,
        };
        return codec
            .map(|codec| InspectedAudio { codec, ext })
            .ok_or_else(|| "audio validation failed: codec unavailable".into());
    }
    let codec = Regex::new(r"(?i)Audio:\s*([^,\s]+)")
        .unwrap()
        .captures(&result.stderr)
        .and_then(|captures| captures.get(1).map(|value| value.as_str().to_lowercase()));
    let Some(codec) = codec else {
        return Err("audio validation failed: codec unavailable".into());
    };
    Ok(InspectedAudio { codec, ext })
}

pub async fn embed_cover_in_m4a(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    audio_path: &Path,
    cover_path: &Path,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<PathBuf, String> {
    if audio_path
        .extension()
        .map(|value| value.to_string_lossy().to_lowercase())
        != Some("m4a".into())
    {
        return Err("cover embedding requires M4A".into());
    }
    if !["jpg", "jpeg", "png", "webp"].contains(
        &cover_path
            .extension()
            .map(|value| value.to_string_lossy().to_lowercase())
            .unwrap_or_default()
            .as_str(),
    ) {
        return Err("unsupported cover image".into());
    }
    let stem = audio_path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .strip_suffix(".m4a")
        .unwrap_or_else(|| {
            audio_path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
        });
    let output = audio_path.with_file_name(format!("{stem}.cover-{}.m4a", uuid::Uuid::new_v4()));
    let args = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
        "-i".into(),
        audio_path.to_string_lossy().into_owned(),
        "-i".into(),
        cover_path.to_string_lossy().into_owned(),
        "-map".into(),
        "0:a:0".into(),
        "-map".into(),
        "1:v:0".into(),
        "-c:a".into(),
        "copy".into(),
        "-c:v".into(),
        "mjpeg".into(),
        "-disposition:v:0".into(),
        "attached_pic".into(),
        "-metadata:s:v:0".into(),
        "title=Cover".into(),
        "-metadata:s:v:0".into(),
        "comment=Cover (front)".into(),
        "-movflags".into(),
        "+faststart".into(),
        output.to_string_lossy().into_owned(),
    ];
    let result = run_cancellable_command(
        app,
        coordinator,
        &ffmpeg_command(),
        &args,
        30_000,
        ChildPurpose::Download,
        cancel,
        None,
    )
    .await;
    if result.timed_out
        || result.code != Some(0)
        || fs::metadata(&output)
            .map(|stat| stat.len() < 1024)
            .unwrap_or(true)
    {
        let _ = fs::remove_file(&output);
        return Err("cover mux failed".into());
    }
    Ok(output)
}

pub async fn python_bin(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    cache: &AsyncMutex<Option<String>>,
) -> String {
    if let Ok(command) = std::env::var("TURKIFY_PYTHON") {
        if !command.trim().is_empty() {
            return command.trim().to_string();
        }
    }
    if let Some(tools) = std::env::var_os("TURKIFY_TOOLS_DIR") {
        let candidate = PathBuf::from(tools)
            .join("python")
            .join(crate::executable_name("python"));
        if candidate.is_file() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    let mut cached = cache.lock().await;
    if let Some(command) = cached.clone() {
        return command;
    }
    let result = run_cancellable_command(
        app,
        coordinator,
        "python",
        &["--version".into()],
        10_000,
        ChildPurpose::Download,
        None,
        None,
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

pub async fn run_download_command(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    command: &str,
    args: &[String],
    timeout_ms: u64,
    cancel: Option<watch::Receiver<bool>>,
    progress: Option<Arc<dyn Fn(f64) + Send + Sync>>,
) -> CommandResult {
    run_cancellable_command(
        app,
        coordinator,
        command,
        args,
        timeout_ms,
        ChildPurpose::Download,
        cancel,
        progress,
    )
    .await
}

pub fn extract_media_url(output: &str) -> Option<String> {
    let pattern = Regex::new(r"https?://\S+").unwrap();
    let mut found = Vec::new();
    for value in pattern.find_iter(output).map(|value| value.as_str()) {
        let value = value
            .trim_end_matches(|character| matches!(character, '"' | '\'' | '.' | ',' | ')' | ';'));
        if Regex::new(r"^(https?://)?(www\.|music\.)?(youtube\.com/watch|youtu\.be/)")
            .unwrap()
            .is_match(value)
        {
            found.push(value.to_string());
        }
    }
    found.pop()
}

pub async fn resolve_spotify_media_url(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    root: &Path,
    cache: &AsyncMutex<HashMap<String, (String, u64)>>,
    python_cache: &AsyncMutex<Option<String>>,
    spotify_url: &str,
    title: &str,
    artist: &str,
    expected_duration: u64,
    cancel: Option<watch::Receiver<bool>>,
) -> Option<String> {
    let parsed = url::Url::parse(spotify_url).ok()?;
    let captures = Regex::new(r"(?:^|/)(?:intl-[a-z-]+/)?track/([A-Za-z0-9]{10,30})(?:/|$)")
        .unwrap()
        .captures(parsed.path())?;
    if parsed.scheme() != "https" || parsed.host_str()? != "open.spotify.com" {
        return None;
    }
    let track_id = captures.get(1)?.as_str();
    let key = format!("/track/{}", track_id.to_lowercase());
    if let Some((url, expires)) = cache.lock().await.get(&key).cloned() {
        if expires > now_ms() && !is_stream_url_expired(&url) {
            return Some(url);
        }
        if is_stream_url_expired(&url) {
            cache.lock().await.remove(&key);
        }
    }
    let canonical = format!("https://open.spotify.com/track/{track_id}");
    let mut media_url = None;
    if !title.trim().is_empty() {
        media_url = resolve_youtube_video_id(
            app,
            coordinator,
            root,
            python_cache,
            title,
            artist,
            expected_duration,
            cancel.clone(),
        )
        .await
        .map(|id| format!("https://www.youtube.com/watch?v={id}"));
    }
    if media_url.is_none() {
        let python = python_bin(app, coordinator, python_cache).await;
        let result = run_download_command(
            app,
            coordinator,
            &python,
            &["-m".into(), "spotdl".into(), "url".into(), canonical],
            45_000,
            cancel,
            None,
        )
        .await;
        media_url = if result.timed_out || result.code != Some(0) {
            None
        } else {
            extract_media_url(&format!("{}\n{}", result.stdout, result.stderr))
        };
    }
    if let Some(url) = &media_url {
        let expiry = parse_stream_url_expiry(url);
        let ttl = expiry
            .map(|expiry| {
                (now_ms() + 600_000)
                    .min(expiry.saturating_sub(30_000))
                    .max(10_000)
            })
            .unwrap_or(now_ms() + 600_000);
        cache.lock().await.insert(key, (url.clone(), ttl));
    }
    media_url
}

pub async fn resolve_youtube_video_id(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    root: &Path,
    python_cache: &AsyncMutex<Option<String>>,
    title: &str,
    artist: &str,
    expected_duration: u64,
    cancel: Option<watch::Receiver<bool>>,
) -> Option<String> {
    crate::media_extract::resolve_video_id(
        app,
        coordinator,
        python_cache,
        root,
        title,
        artist,
        (expected_duration > 0).then_some(expected_duration),
        cancel,
    )
    .await
}

pub fn youtube_enforcement_signal(output: &str) -> bool {
    let lower = output.to_lowercase();
    Regex::new(r"(?:http(?:\s+error)?|status(?:\s+code)?|code|error|returned)\s*:?\s*429\b")
        .unwrap()
        .is_match(&lower)
        || Regex::new(r"sign in to confirm|not a bot|too many requests|rate limit")
            .unwrap()
            .is_match(&lower)
}

pub async fn download_tracked_audio(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    root: &Path,
    python_cache: &AsyncMutex<Option<String>>,
    origin: &str,
    external_id: &str,
    title: &str,
    format: AudioFormat,
    output_dir: &Path,
) -> Result<PathBuf, String> {
    fs::create_dir_all(output_dir).map_err(|error| error.to_string())?;
    let url = if origin == "youtube" {
        let id = external_id.strip_prefix("youtube-").unwrap_or_default();
        if !Regex::new(r"^[A-Za-z0-9_-]{6,20}$").unwrap().is_match(id) {
            return Err("invalid youtube id".into());
        }
        format!("https://www.youtube.com/watch?v={id}")
    } else {
        let id = external_id.strip_prefix("spotify-").unwrap_or_default();
        if !Regex::new(r"^[A-Za-z0-9]{10,30}$").unwrap().is_match(id) {
            return Err("invalid spotify id".into());
        }
        format!("https://open.spotify.com/track/{id}")
    };
    let result = if origin == "youtube" {
        let mut params = crate::media_extract::base_params(root, false, true);
        params["formatSelector"] = json!(format.probe_selector());
        params["outputTemplate"] = json!(output_dir
            .join("replacement.%(ext)s")
            .to_string_lossy()
            .into_owned());
        if let Some(dir) = bundled_ffmpeg_dir() {
            params["ffmpegDir"] = json!(dir.to_string_lossy().into_owned());
        }
        let mut result = crate::media_extract::command_result(
            crate::media_extract::download_media(
                app,
                coordinator,
                python_cache,
                root,
                &url,
                params.clone(),
                120_000,
                None,
                None,
            )
            .await,
        );
        if (result.timed_out || result.code != Some(0))
            && is_sign_in_required(&format!("{}\n{}", result.stdout, result.stderr))
        {
            params["fallback"] = json!(true);
            result = crate::media_extract::command_result(
                crate::media_extract::download_media(
                    app,
                    coordinator,
                    python_cache,
                    root,
                    &url,
                    params.clone(),
                    120_000,
                    None,
                    None,
                )
                .await,
            );
        }
        if (result.timed_out || result.code != Some(0))
            && is_age_restricted(&format!("{}\n{}", result.stdout, result.stderr))
        {
            let cleaned = title.trim().chars().take(200).collect::<String>();
            if cleaned.encode_utf16().count() >= 2 {
                if let Ok(candidates) = crate::media_extract::search_flat(
                    app,
                    coordinator,
                    python_cache,
                    root,
                    &cleaned,
                    5,
                    None,
                )
                .await
                {
                    if let Some(best) =
                        crate::playback_api::pick_best_candidate(&candidates, None, &cleaned)
                    {
                        let replacement = format!("https://www.youtube.com/watch?v={}", best.id);
                        result = crate::media_extract::command_result(
                            crate::media_extract::download_media(
                                app,
                                coordinator,
                                python_cache,
                                root,
                                &replacement,
                                params,
                                120_000,
                                None,
                                None,
                            )
                            .await,
                        );
                    }
                }
            }
        }
        result
    } else {
        let watch = resolve_youtube_video_id(
            app,
            coordinator,
            root,
            python_cache,
            title,
            "",
            0,
            None,
        )
        .await;
        match watch {
            Some(id) => {
                let mut params = crate::media_extract::base_params(root, false, true);
                params["formatSelector"] = json!(format.probe_selector());
                params["outputTemplate"] = json!(output_dir
                    .join("replacement.%(ext)s")
                    .to_string_lossy()
                    .into_owned());
                if let Some(dir) = bundled_ffmpeg_dir() {
                    params["ffmpegDir"] = json!(dir.to_string_lossy().into_owned());
                }
                let watch_url = format!("https://www.youtube.com/watch?v={id}");
                crate::media_extract::command_result(
                    crate::media_extract::download_media(
                        app,
                        coordinator,
                        python_cache,
                        root,
                        &watch_url,
                        params,
                        120_000,
                        None,
                        None,
                    )
                    .await,
                )
            }
            None => CommandResult {
                code: Some(1),
                stderr: "Eşleşen ses bulunamadı.".into(),
                ..Default::default()
            },
        }
    };
    if result.timed_out || result.code != Some(0) {
        let output = format!("{}\n{}", result.stdout, result.stderr);
        if youtube_enforcement_signal(&output) {
            return Err(YOUTUBE_RATE_LIMITED.into());
        }
        return Err("provider download failed".into());
    }
    find_audio(output_dir).ok_or_else(|| "provider returned no audio".to_string())
}

fn find_audio(dir: &Path) -> Option<PathBuf> {
    const EXTENSIONS: &[&str] = &[
        ".m4a", ".opus", ".webm", ".ogg", ".oga", ".aac", ".mp3", ".flac",
    ];
    let entries = fs::read_dir(dir)
        .ok()?
        .filter_map(Result::ok)
        .collect::<Vec<_>>();
    for extension in EXTENSIONS {
        if let Some(entry) = entries.iter().find(|entry| {
            entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
                && entry
                    .file_name()
                    .to_string_lossy()
                    .to_lowercase()
                    .ends_with(extension)
        }) {
            return Some(entry.path());
        }
    }
    for entry in entries {
        if entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
            if let Some(found) = find_audio(&entry.path()) {
                return Some(found);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_and_headers_match_next() {
        assert_eq!(sanitize_download_file_name("CON", 80), "_CON");
        assert_eq!(sanitize_download_file_name("a/b:c", 80), "a b c");
        assert_eq!(sanitize_download_file_name("...  ", 80), "parca");
        assert_eq!(build_content_disposition("Türkçe ’ parça.m4a"), "inline; filename=\"T_rk_e _ par_a.m4a\"; filename*=UTF-8''T%C3%BCrk%C3%A7e%20%E2%80%99%20par%C3%A7a.m4a");
        assert_eq!(
            decode_html_entities("Howl&#39;s &amp; &#x1F600;"),
            "Howl's & 😀"
        );
        assert_eq!(decode_html_entities("&#38;lt;"), "&lt;");
    }

    #[test]
    fn provider_parsers_are_bounded() {
        assert_eq!(
            extract_media_url("x https://youtu.be/abc123,. y"),
            Some("https://youtu.be/abc123".into())
        );
        assert!(youtube_enforcement_signal(
            "ERROR: HTTP Error 429: Too Many Requests"
        ));
        assert!(!youtube_enforcement_signal("429.0KiB/s"));
        assert!(!youtube_enforcement_signal("ERROR: HTTP Error 403: Forbidden"));
    }

    #[test]
    fn audio_containers_are_recognised_without_ffmpeg() {
        let dir = std::env::temp_dir().join(format!("turkify-sniff-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let mut mp4 = vec![0, 0, 0, 24];
        mp4.extend_from_slice(b"ftypM4A ");
        mp4.extend_from_slice(&[0, 0, 0, 0]);
        mp4.extend_from_slice(b"M4A ");
        mp4.extend_from_slice(&[0, 0, 0, 16]);
        mp4.extend_from_slice(b"moov");
        mp4.extend_from_slice(&[0, 0, 0, 8]);
        mp4.extend_from_slice(b"mp4a");
        let mut ogg = b"OggS".to_vec();
        ogg.extend_from_slice(&[0, 2]);
        ogg.extend_from_slice(b"OpusHead");
        let mut webm = vec![0x1A, 0x45, 0xDF, 0xA3];
        webm.extend_from_slice(b"A_OPUS");
        for (name, bytes, codec) in [
            ("a.m4a", mp4, "aac"),
            ("b.ogg", ogg, "opus"),
            ("c.webm", webm, "opus"),
        ] {
            let path = dir.join(name);
            fs::write(&path, bytes).unwrap();
            assert_eq!(sniff_audio(&path).expect(name).codec, codec);
        }
        fs::write(dir.join("junk.m4a"), b"not audio at all").unwrap();
        assert!(sniff_audio(&dir.join("junk.m4a")).is_none());
        assert!(sniff_audio(&dir.join("missing.m4a")).is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ffmpeg_failures_never_fall_back_to_the_extension() {
        let failed = CommandResult {
            code: Some(1),
            stderr: "ffmpeg exited with an error".into(),
            ..Default::default()
        };
        assert!(inspected_audio_from_ffmpeg(&failed, ".m4a".into()).is_err());
        let timed_out = CommandResult {
            timed_out: true,
            ..Default::default()
        };
        assert!(inspected_audio_from_ffmpeg(&timed_out, ".m4a".into()).is_err());
        let no_codec = CommandResult {
            code: Some(0),
            stderr: "no audio here".into(),
            ..Default::default()
        };
        assert!(inspected_audio_from_ffmpeg(&no_codec, ".m4a".into()).is_err());
        let ok = CommandResult {
            code: Some(0),
            stderr: "Stream #0:0: Audio: aac, 44100 Hz".into(),
            ..Default::default()
        };
        assert_eq!(
            inspected_audio_from_ffmpeg(&ok, ".m4a".into())
                .unwrap()
                .codec,
            "aac"
        );
    }

    #[test]
    fn unfinished_format_fragments_are_not_media_candidates() {
        let root = std::env::temp_dir().join(format!(
            "turkify-find-media-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("song.f137.mp3"), b"partial").unwrap();
        fs::write(root.join("song.mp3"), b"finished").unwrap();
        let found = find_first_media(&root, false).unwrap();
        assert_eq!(found.file_name().unwrap(), "song.mp3");
        let _ = fs::remove_dir_all(&root);
    }
}
