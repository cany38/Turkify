use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use bytes::Bytes;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use hyper::{Request, Response, StatusCode};
use serde_json::{json, Map, Value};
use tauri::AppHandle;
use tokio::io::AsyncReadExt;

use crate::download_api::{error, host_only_rejection, response};
use crate::media::{BodyError, ResponseBody};
use crate::remote_error::now_ms;

const BLOCK: usize = 512;
const MAX_BODY: usize = 4 * 1024 * 1024;
const MAX_SETTINGS: usize = 2 * 1024 * 1024;
const MAX_FIELDS: usize = 8;
pub(crate) const MAX_HISTORY_ENTRIES: usize = 5_000;

#[derive(Clone)]
struct ArchiveFile {
    name: String,
    path: PathBuf,
    size: u64,
}

struct ArchivePlan {
    tracks: Vec<Value>,
    files: Vec<ArchiveFile>,
    library: Value,
    skipped_large: u64,
}

fn durations(musics: &Path) -> HashMap<String, (u64, f64, f64)> {
    let Ok(text) = fs::read_to_string(musics.join(".turkify-durations.json")) else {
        return HashMap::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return HashMap::new();
    };
    value
        .as_object()
        .into_iter()
        .flat_map(|record| record.iter())
        .filter_map(|(name, value)| {
            Some((
                name.clone(),
                (
                    value.get("size")?.as_u64()?,
                    value.get("modifiedAt")?.as_f64()?,
                    value.get("duration")?.as_f64()?,
                ),
            ))
        })
        .collect()
}

fn plan(musics: &Path) -> ArchivePlan {
    let meta = crate::codec_migration::ensure_library_ids(musics);
    let library = crate::library_write::read_library_for_transfer(musics);
    let durations = durations(musics);
    let hidden = library
        .get("removedTrackIds")
        .and_then(Value::as_array)
        .map(|ids| ids.iter().filter_map(Value::as_str).collect::<HashSet<_>>())
        .unwrap_or_default();
    let names = fs::read_dir(musics)
        .ok()
        .into_iter()
        .flat_map(|entries| entries.filter_map(Result::ok))
        .filter(|entry| {
            entry
                .file_type()
                .map(|kind| kind.is_file())
                .unwrap_or(false)
        })
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect::<HashSet<_>>();
    let mut audio_names = names
        .iter()
        .filter(|name| !name.starts_with('.'))
        .filter(|name| {
            matches!(
                Path::new(name)
                    .extension()
                    .and_then(|value| value.to_str())
                    .map(|value| value.to_lowercase())
                    .unwrap_or_default()
                    .as_str(),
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
            )
        })
        .cloned()
        .collect::<Vec<_>>();
    audio_names.sort();
    let mut tracks = Vec::new();
    let mut files = Vec::new();
    let mut skipped_large = 0;
    for file_name in audio_names {
        let audio_path = musics.join(&file_name);
        let Ok(stat) = fs::metadata(&audio_path) else {
            continue;
        };
        if !stat.is_file() || stat.len() == 0 {
            continue;
        }
        let extension = Path::new(&file_name)
            .extension()
            .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
            .unwrap_or_default();
        let video = matches!(
            extension.as_str(),
            ".mp4" | ".m4v" | ".webm" | ".mkv" | ".mov"
        );
        if stat.len()
            > if video {
                4096 * 1024 * 1024
            } else {
                200 * 1024 * 1024
            }
        {
            skipped_large += 1;
            continue;
        }
        let record = meta.get(&file_name);
        let track_id = record
            .and_then(|entry| entry.get("libraryId"))
            .and_then(Value::as_str)
            .map(|id| format!("download-{id}"))
            .unwrap_or_else(|| format!("disk-{file_name}"));
        if hidden.contains(track_id.as_str()) {
            continue;
        }
        let number = format!("{:05}", tracks.len() + 1);
        let entry = format!("media/{number}{extension}");
        let stem = &file_name[..file_name.len() - extension.len()];
        let mut cover = None;
        let candidates = record
            .and_then(|entry| entry.get("coverFile"))
            .and_then(Value::as_str)
            .into_iter()
            .map(str::to_string)
            .chain([".jpg", ".jpeg", ".png", ".webp"].map(|ext| format!("{stem}{ext}")));
        for candidate in candidates {
            let cover_ext = Path::new(&candidate)
                .extension()
                .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
                .unwrap_or_default();
            if !matches!(cover_ext.as_str(), ".jpg" | ".jpeg" | ".png" | ".webp")
                || !names.contains(&candidate)
            {
                continue;
            }
            let path = musics.join(&candidate);
            let Ok(stat) = fs::metadata(&path) else {
                continue;
            };
            if !stat.is_file() || stat.len() == 0 || stat.len() > 5 * 1024 * 1024 {
                continue;
            }
            cover = Some((
                candidate.clone(),
                path.clone(),
                stat.len(),
                cover_ext.clone(),
            ));
            files.push(ArchiveFile {
                name: format!("covers/{number}{cover_ext}"),
                path,
                size: stat.len(),
            });
            break;
        }
        let modified_at = stat
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|time| time.as_millis() as f64)
            .unwrap_or_default();
        let duration = durations
            .get(&file_name)
            .filter(|(size, modified, duration)| {
                *size == stat.len() && (*modified - modified_at).abs() < 1.0 && *duration > 0.0
            })
            .map(|(_, _, duration)| *duration)
            .unwrap_or(0.0);
        files.push(ArchiveFile {
            name: entry.clone(),
            path: audio_path,
            size: stat.len(),
        });
        let mut track = Map::new();
        track.insert("trackId".into(), json!(track_id));
        track.insert("entry".into(), json!(entry));
        track.insert("fileName".into(), json!(file_name));
        track.insert("size".into(), json!(stat.len()));
        track.insert(
            "title".into(),
            json!(record
                .and_then(|entry| entry.get("title"))
                .and_then(Value::as_str)
                .filter(|title| !title.is_empty())
                .unwrap_or(stem)),
        );
        track.insert(
            "artist".into(),
            json!(record
                .and_then(|entry| entry.get("artist"))
                .and_then(Value::as_str)
                .unwrap_or_default()),
        );
        track.insert(
            "album".into(),
            json!(record
                .and_then(|entry| entry.get("album"))
                .and_then(Value::as_str)
                .unwrap_or_default()),
        );
        track.insert("duration".into(), js_number(duration));
        for key in ["origin", "externalId", "libraryId"] {
            if let Some(value) = record.and_then(|entry| entry.get(key)) {
                track.insert(key.into(), value.clone());
            }
        }
        if let Some(previous) = record
            .and_then(|entry| entry.get("previousFileNames"))
            .and_then(Value::as_array)
            .filter(|items| !items.is_empty())
        {
            track.insert("previousFileNames".into(), Value::Array(previous.clone()));
        }
        if let Some((file_name, _, size, _)) = &cover {
            let entry_name = format!(
                "covers/{number}{}",
                Path::new(file_name)
                    .extension()
                    .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
                    .unwrap_or_default()
            );
            track.insert(
                "cover".into(),
                json!({"entry":entry_name,"fileName":file_name,"size":size}),
            );
        }
        tracks.push(Value::Object(track));
    }
    ArchivePlan {
        tracks,
        files,
        library,
        skipped_large,
    }
}

fn js_number(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
        json!(value as i64)
    } else {
        serde_json::Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}

fn clean_remix(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let speed = object
        .get("speed")?
        .as_f64()
        .filter(|value| value.is_finite())?
        .clamp(0.5, 2.0);
    let reverb = object
        .get("reverb")?
        .as_f64()
        .filter(|value| value.is_finite())?
        .clamp(0.0, 1.0);
    let bass = object
        .get("bass")?
        .as_f64()
        .filter(|value| value.is_finite())?
        .clamp(0.0, 1.0);
    Some(json!({"speed":js_number(speed),"reverb":js_number(reverb),"bass":js_number(bass)}))
}

fn clean_settings(input: &Value) -> Value {
    let Some(record) = input.as_object() else {
        return json!({});
    };
    let mut out = Map::new();
    if let Some(key) = record
        .get("youtube")
        .and_then(|value| value.get("apiKey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| {
            regex::Regex::new(r"^AIza[0-9A-Za-z_-]{35}$")
                .unwrap()
                .is_match(key)
        })
    {
        out.insert("youtube".into(), json!({"apiKey":key}));
    }
    if let Some(format) = record
        .get("audioFormat")
        .and_then(Value::as_str)
        .filter(|format| matches!(*format, "aac" | "opus"))
    {
        out.insert("audioFormat".into(), json!(format));
    }
    if let Some(eq) = record.get("eq").and_then(Value::as_array) {
        out.insert(
            "eq".into(),
            Value::Array(
                (0..8)
                    .map(|index| {
                        js_number(
                            eq.get(index)
                                .and_then(Value::as_f64)
                                .filter(|value| value.is_finite())
                                .unwrap_or(0.0)
                                .clamp(-20.0, 20.0),
                        )
                    })
                    .collect(),
            ),
        );
    }
    if let Some(remix) = record.get("remix").and_then(clean_remix) {
        out.insert("remix".into(), remix);
    }
    if let Some(track_remix) = record.get("trackRemix").and_then(Value::as_object) {
        let mut cleaned = Map::new();
        for (id, value) in track_remix {
            if id.is_empty() || id.len() > 512 || id.starts_with("blob:") {
                continue;
            }
            let Some(remix) = clean_remix(value) else {
                continue;
            };
            let object = remix.as_object().unwrap();
            if object.get("speed").and_then(Value::as_f64) == Some(1.0)
                && object.get("reverb").and_then(Value::as_f64) == Some(0.0)
                && object.get("bass").and_then(Value::as_f64) == Some(0.0)
            {
                continue;
            }
            cleaned.insert(id.clone(), remix);
            if cleaned.len() >= 500 {
                break;
            }
        }
        if !cleaned.is_empty() {
            out.insert("trackRemix".into(), Value::Object(cleaned));
        }
    }
    if let Some(history) = record.get("history").and_then(Value::as_object) {
        let mut entries = history
            .iter()
            .filter(|(id, value)| {
                !id.is_empty() && id.len() <= 512 && !id.starts_with("blob:") && value.is_object()
            })
            .filter_map(|(id, value)| {
                let count = value
                    .get("count")?
                    .as_f64()
                    .filter(|count| count.fract() == 0.0 && *count >= 0.0)?;
                let last = value
                    .get("lastPlayed")?
                    .as_f64()
                    .filter(|last| last.is_finite())?;
                Some((id, count, last))
            })
            .collect::<Vec<_>>();
        entries.sort_by(|left, right| {
            right
                .1
                .partial_cmp(&left.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    right
                        .2
                        .partial_cmp(&left.2)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
        });
        let mut cleaned = Map::new();
        // Same cap as transfer-archive.ts MAX_HISTORY_ENTRIES.
        for (id, count, last) in entries.into_iter().take(MAX_HISTORY_ENTRIES) {
            cleaned.insert(
                id.clone(),
                json!({"count":js_number(count),"lastPlayed":js_number(last)}),
            );
        }
        if !cleaned.is_empty() {
            out.insert("history".into(), Value::Object(cleaned));
        }
    }
    out.extend(crate::settings_api::clean_wrapped_fields(record));
    Value::Object(out)
}

fn octal(header: &mut [u8], offset: usize, length: usize, value: u64) {
    let digits = format!("{value:o}");
    let text = format!("{}{}\0", "0".repeat(length - 1 - digits.len()), digits);
    header[offset..offset + length].copy_from_slice(text.as_bytes());
}

fn tar_header(name: &str, size: u64, mtime: u64) -> [u8; BLOCK] {
    let mut header = [0u8; BLOCK];
    let bytes = name.as_bytes();
    assert!(bytes.len() <= 100);
    header[..bytes.len()].copy_from_slice(bytes);
    octal(&mut header, 100, 8, 0o644);
    octal(&mut header, 108, 8, 0);
    octal(&mut header, 116, 8, 0);
    octal(&mut header, 124, 12, size);
    octal(&mut header, 136, 12, mtime);
    header[148..156].fill(0x20);
    header[156] = 0x30;
    header[257..265].copy_from_slice(b"ustar 00");
    let checksum: u64 = header.iter().map(|byte| *byte as u64).sum();
    let text = format!("{:06o}\0 ", checksum);
    header[148..156].copy_from_slice(text.as_bytes());
    header
}

fn padded(size: usize) -> usize {
    size.div_ceil(BLOCK) * BLOCK
}

fn manifest(plan: &ArchivePlan, settings: &Value, created_at: u64) -> Vec<u8> {
    let library = if let Some(playlists) = plan.library.get("playlists").and_then(Value::as_array) {
        let mut library = plan.library.clone();
        let cleaned = playlists
            .iter()
            .map(|playlist| {
                if playlist
                    .get("cover")
                    .and_then(Value::as_str)
                    .is_some_and(|cover| cover.starts_with("data:") && cover.len() > 200_000)
                {
                    let mut object = playlist.as_object().cloned().unwrap_or_default();
                    object.remove("cover");
                    Value::Object(object)
                } else {
                    playlist.clone()
                }
            })
            .collect::<Vec<_>>();
        library
            .as_object_mut()
            .unwrap()
            .insert("playlists".into(), Value::Array(cleaned));
        library
    } else {
        plan.library.clone()
    };
    serde_json::to_vec(&json!({"format":"turkify-transfer","version":1,"createdAt":created_at,"tracks":plan.tracks,"library":library,"settings":settings})).unwrap()
}

fn archive_stream(plan: ArchivePlan, settings: Value, created_at: u64) -> (ResponseBody, u64) {
    let manifest = manifest(&plan, &settings, created_at);
    let total = BLOCK
        + padded(manifest.len())
        + plan
            .files
            .iter()
            .map(|file| BLOCK + padded(file.size as usize))
            .sum::<usize>()
        + BLOCK * 2;
    let mtime = created_at / 1000;
    let stream = async_stream::stream! {
        yield Ok::<Frame<Bytes>, BodyError>(Frame::data(Bytes::from(tar_header("turkify-transfer.json", manifest.len() as u64, mtime).to_vec())));
        yield Ok(Frame::data(Bytes::from(manifest.clone())));
        let padding = padded(manifest.len()) - manifest.len();
        if padding > 0 { yield Ok(Frame::data(Bytes::from(vec![0; padding]))); }
        for file in plan.files {
            yield Ok(Frame::data(Bytes::from(tar_header(&file.name, file.size, mtime).to_vec())));
            let mut remaining = file.size;
            let mut handle = match tokio::fs::File::open(&file.path).await {
                Ok(handle) => Some(handle),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(error) => Err(error)?,
            };
            if let Some(handle) = &mut handle {
                let mut buffer = vec![0u8; 256 * 1024];
                while remaining > 0 {
                    let wanted = remaining.min(buffer.len() as u64) as usize;
                    let read = handle.read(&mut buffer[..wanted]).await?;
                    if read == 0 { break }
                    remaining -= read as u64;
                    yield Ok(Frame::data(Bytes::from(buffer[..read].to_vec())));
                }
            }
            if remaining > 0 {
                while remaining > 0 {
                    let count = remaining.min(256 * 1024) as usize;
                    remaining -= count as u64;
                    yield Ok(Frame::data(Bytes::from(vec![0; count])));
                }
            }
            let padding = padded(file.size as usize) - file.size as usize;
            if padding > 0 { yield Ok(Frame::data(Bytes::from(vec![0; padding]))); }
        }
        yield Ok(Frame::data(Bytes::from(vec![0; BLOCK * 2])));
    };
    (StreamBody::new(stream).boxed_unsync(), total as u64)
}

async fn read_limited(body: hyper::body::Incoming) -> Result<Vec<u8>, ()> {
    let mut body = body;
    let mut output = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = frame.map_err(|_| ())?;
        let Some(data) = frame.data_ref() else {
            continue;
        };
        if output.len() + data.len() > MAX_BODY {
            return Err(());
        }
        output.extend_from_slice(data);
    }
    Ok(output)
}

fn form_settings(content_type: &str, body: &[u8]) -> Result<Value, ()> {
    let raw = if content_type.starts_with("application/x-www-form-urlencoded") {
        let fields = url::form_urlencoded::parse(body).collect::<Vec<_>>();
        if fields.len() > MAX_FIELDS {
            return Err(());
        }
        fields
            .into_iter()
            .find(|(key, _)| key == "settings")
            .map(|(_, value)| value.into_owned())
            .unwrap_or_default()
    } else if content_type.starts_with("multipart/form-data") {
        let boundary = content_type
            .split("boundary=")
            .nth(1)
            .ok_or(())?
            .split(';')
            .next()
            .unwrap_or_default()
            .trim_matches('"');
        if boundary.is_empty() {
            return Err(());
        }
        let text = String::from_utf8_lossy(body);
        let marker = format!("--{boundary}");
        let parts = text.split(&marker).collect::<Vec<_>>();
        if parts.len().saturating_sub(2) > MAX_FIELDS {
            return Err(());
        }
        parts
            .into_iter()
            .find_map(|part| {
                let (headers, content) = part.split_once("\r\n\r\n")?;
                if !headers.to_lowercase().contains("name=\"settings\"") {
                    return None;
                }
                Some(content.trim_end_matches("\r\n").to_string())
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    if raw.is_empty() {
        return Ok(json!({}));
    }
    if raw.len() > MAX_SETTINGS {
        return Err(());
    }
    let parsed = serde_json::from_str::<Value>(&raw).map_err(|_| ())?;
    Ok(clean_settings(&parsed))
}

pub async fn handle_transfer_export_request(
    request: Request<hyper::body::Incoming>,
    _app: &AppHandle,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    if request.uri().path() != "/api/transfer-export" {
        return None;
    }
    if let Some(rejection) = host_only_rejection(&request) {
        return Some(rejection);
    }
    let musics = crate::media::musics_dir(root);
    if request.method() == hyper::Method::GET {
        let plan = plan(&musics);
        let covers = plan
            .tracks
            .iter()
            .filter(|track| track.get("cover").is_some())
            .count();
        let bytes = plan.files.iter().map(|file| file.size).sum::<u64>();
        let mut response = response(
            StatusCode::OK,
            json!({"summary":{"tracks":plan.tracks.len(),"covers":covers,"bytes":bytes,"skippedLarge":plan.skipped_large}}),
        );
        response.headers_mut().insert(
            http::header::CACHE_CONTROL,
            http::HeaderValue::from_static("no-store"),
        );
        return Some(response);
    }
    if request.method() != hyper::Method::POST {
        return None;
    }
    let content_type = request
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let Ok(body) = read_limited(request.into_body()).await else {
        return Some(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Ayar paketi cok buyuk.",
        ));
    };
    let fields_too_many = content_type.starts_with("application/x-www-form-urlencoded")
        && url::form_urlencoded::parse(&body).count() > MAX_FIELDS;
    if fields_too_many {
        return Some(error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Gecersiz istek govdesi.",
        ));
    }
    let settings = match form_settings(&content_type, &body) {
        Ok(settings) => settings,
        Err(()) if body.len() > MAX_SETTINGS => {
            return Some(error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Ayar paketi cok buyuk.",
            ))
        }
        Err(()) => return Some(error(StatusCode::BAD_REQUEST, "Gecersiz istek govdesi.")),
    };
    let plan = plan(&musics);
    let created_at = std::env::var("TURKIFY_TEST_CREATED_AT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or_else(now_ms);
    let (body, _size) = archive_stream(plan, settings, created_at);
    let day = time::OffsetDateTime::from_unix_timestamp((created_at / 1000) as i64)
        .unwrap()
        .format(&time::format_description::parse("[year]-[month]-[day]").unwrap())
        .unwrap();
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/x-tar"),
    );
    response.headers_mut().insert(
        http::header::CONTENT_DISPOSITION,
        http::HeaderValue::from_str(&format!(
            "attachment; filename=\"Turkify-iPhone-{day}.tar\""
        ))
        .unwrap(),
    );
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    Some(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fractional_duration_cache_timestamp_is_reused() {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("transfer-archive-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let musics = root.join("Musics");
        std::fs::create_dir_all(&musics).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(root);
        let media = musics.join("song.mp3");
        std::fs::write(&media, b"song").unwrap();
        let stat = std::fs::metadata(&media).unwrap();
        let modified_at = stat
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as f64;
        std::fs::write(
            musics.join(".turkify-durations.json"),
            format!(
                r#"{{"song.mp3":{{"size":{},"modifiedAt":{},"duration":123.5}}}}"#,
                stat.len(),
                modified_at + 0.25
            ),
        )
        .unwrap();

        let plan = plan(&musics);
        assert_eq!(plan.tracks.len(), 1);
        assert_eq!(plan.tracks[0]["duration"], json!(123.5));
    }

    #[test]
    fn modified_at_cache_rejects_one_ms_difference() {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!(
                "transfer-archive-negative-test-{}",
                std::process::id()
            ));
        let _ = std::fs::remove_dir_all(&root);
        let musics = root.join("Musics");
        std::fs::create_dir_all(&musics).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(root);
        let media = musics.join("song.mp3");
        std::fs::write(&media, b"song").unwrap();
        let stat = std::fs::metadata(&media).unwrap();
        let modified_at = stat
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as f64;
        std::fs::write(
            musics.join(".turkify-durations.json"),
            format!(
                r#"{{"song.mp3":{{"size":{},"modifiedAt":{},"duration":123.5}}}}"#,
                stat.len(),
                modified_at + 1.0
            ),
        )
        .unwrap();

        let plan = plan(&musics);
        assert_eq!(plan.tracks.len(), 1);
        assert_eq!(plan.tracks[0]["duration"], json!(0));
    }

    #[test]
    fn ustar_header_has_next_layout_and_checksum() {
        let header = tar_header("media/00001.m4a", 1234, 42);
        assert_eq!(&header[..15], b"media/00001.m4a");
        assert_eq!(&header[257..265], b"ustar 00");
        assert_eq!(&header[156], &0x30);
        assert_eq!(&header[124..136], b"00000002322\0");
        assert_eq!(&header[136..148], b"00000000052\0");
    }

    #[test]
    fn settings_are_cleaned_in_next_order() {
        let settings = clean_settings(
            &json!({"audioFormat":"bad","eq":[30,"x",-30],"remix":{"speed":3,"reverb":-1,"bass":0.5},"history":{"a":{"count":1,"lastPlayed":2},"b":{"count":3,"lastPlayed":1}}}),
        );
        assert_eq!(settings["remix"]["speed"], 2.0);
        assert_eq!(settings["remix"]["reverb"], 0.0);
        assert_eq!(
            settings["history"]
                .as_object()
                .unwrap()
                .keys()
                .next()
                .unwrap(),
            "b"
        );
    }

    #[test]
    fn history_cap_matches_the_typescript_archive() {
        let mut history = Map::new();
        for index in 0..5_200 {
            history.insert(
                format!("track-{index}"),
                json!({"count": index, "lastPlayed": index}),
            );
        }
        let settings = clean_settings(&json!({ "history": history }));
        let kept = settings["history"].as_object().unwrap();
        assert_eq!(kept.len(), MAX_HISTORY_ENTRIES);
        assert_eq!(MAX_HISTORY_ENTRIES, 5_000);
        assert!(kept.contains_key("track-5199"));
        assert!(!kept.contains_key("track-0"));
    }
}
