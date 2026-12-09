use std::collections::HashSet;
use std::env;
use std::error::Error;
use std::path::{Path, PathBuf};

use bytes::Bytes;
use futures_util::StreamExt;
use http::header::{HeaderName, HeaderValue};
use http::StatusCode;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

pub type BodyError = Box<dyn Error + Send + Sync>;
pub type ResponseBody = UnsyncBoxBody<Bytes, BodyError>;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RangeResult {
    Full,
    Partial { start: u64, end: u64 },
    Unsatisfiable,
}

fn json_response(status: StatusCode, message: &str, head: bool) -> http::Response<ResponseBody> {
    let body = if head {
        Bytes::new()
    } else {
        Bytes::from(serde_json::to_string(&serde_json::json!({ "error": message })).unwrap())
    };
    let mut response = http::Response::new(
        Full::new(body)
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if head {
        response
            .headers_mut()
            .insert(http::header::CONTENT_LENGTH, HeaderValue::from_static("0"));
    }
    response
}

fn response_with_headers(
    status: StatusCode,
    content_type: &str,
    cache_control: &str,
    content_length: Option<u64>,
    content_range: Option<String>,
    body: ResponseBody,
) -> http::Response<ResponseBody> {
    let mut response = http::Response::new(body);
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_str(content_type).unwrap(),
    );
    response.headers_mut().insert(
        HeaderName::from_static("accept-ranges"),
        HeaderValue::from_static("bytes"),
    );
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        HeaderValue::from_str(cache_control).unwrap(),
    );
    if let Some(length) = content_length {
        response.headers_mut().insert(
            http::header::CONTENT_LENGTH,
            HeaderValue::from_str(&length.to_string()).unwrap(),
        );
    }
    if let Some(range) = content_range {
        response.headers_mut().insert(
            HeaderName::from_static("content-range"),
            HeaderValue::from_str(&range).unwrap(),
        );
    }
    response
}

fn empty_body() -> ResponseBody {
    Full::new(Bytes::new())
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub fn content_type(extension: &str) -> Option<&'static str> {
    Some(match extension {
        ".mp3" | ".mp2" => "audio/mpeg",
        ".m4a" | ".alac" => "audio/mp4",
        ".opus" => "audio/opus",
        ".ogg" | ".oga" | ".spx" => "audio/ogg",
        ".webm" => "audio/webm",
        ".wav" => "audio/wav",
        ".flac" => "audio/flac",
        ".aac" => "audio/aac",
        ".wma" => "audio/x-ms-wma",
        ".aiff" | ".aif" => "audio/aiff",
        ".amr" => "audio/amr",
        ".awb" => "audio/amr-wb",
        ".mka" => "audio/x-matroska",
        ".caf" => "audio/x-caf",
        ".ac3" => "audio/ac3",
        ".dts" => "audio/vnd.dts",
        ".wv" => "audio/x-wavpack",
        ".ape" => "audio/x-ape",
        ".mpc" => "audio/x-musepack",
        ".3ga" => "audio/3gpp",
        ".mp4" | ".m4v" => "video/mp4",
        ".mkv" => "video/x-matroska",
        ".mov" => "video/quicktime",
        ".3gp" => "video/3gpp",
        ".3g2" => "video/3gpp2",
        ".ogv" => "video/ogg",
        ".avi" => "video/x-msvideo",
        ".wmv" => "video/x-ms-wmv",
        ".flv" => "video/x-flv",
        ".f4v" => "video/x-flv",
        ".ts" => "video/mp2t",
        ".mts" | ".m2ts" => "video/mp2t",
        ".mpg" | ".mpeg" | ".m2v" => "video/mpeg",
        ".vob" => "video/dvd",
        ".divx" => "video/divx",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".png" => "image/png",
        ".webp" => "image/webp",
        _ => return None,
    })
}

fn extension(file_name: &str) -> String {
    Path::new(file_name)
        .extension()
        .map(|extension| format!(".{}", extension.to_string_lossy()).to_lowercase())
        .unwrap_or_default()
}

pub(crate) fn parse_range(value: &str, size: u64) -> RangeResult {
    let Some(range) = value.strip_prefix("bytes=") else {
        return RangeResult::Full;
    };
    let Some((start_raw, end_raw)) = range.split_once('-') else {
        return RangeResult::Full;
    };
    if end_raw.contains('-')
        || !start_raw.bytes().all(|byte| byte.is_ascii_digit())
        || !end_raw.bytes().all(|byte| byte.is_ascii_digit())
    {
        return RangeResult::Full;
    }
    let mut start = if start_raw.is_empty() {
        0
    } else {
        match start_raw.parse::<u64>() {
            Ok(value) => value,
            Err(_) => return RangeResult::Unsatisfiable,
        }
    };
    let mut end = if end_raw.is_empty() {
        size.saturating_sub(1)
    } else {
        match end_raw.parse::<u64>() {
            Ok(value) => value,
            Err(_) => return RangeResult::Unsatisfiable,
        }
    };
    if start_raw.is_empty() && !end_raw.is_empty() {
        let suffix = match end_raw.parse::<u64>() {
            Ok(value) => value,
            Err(_) => return RangeResult::Unsatisfiable,
        };
        start = size.saturating_sub(suffix);
        end = size.saturating_sub(1);
    }
    if start > end || start >= size {
        return RangeResult::Unsatisfiable;
    }
    end = end.min(size.saturating_sub(1));
    RangeResult::Partial { start, end }
}

fn valid_library_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 120
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

pub fn is_meta_entry(value: &Value) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    if !record.get("title").is_some_and(Value::is_string)
        || !record.get("artist").is_some_and(Value::is_string)
        || !record.get("album").is_some_and(Value::is_string)
    {
        return false;
    }
    if record.get("origin").is_some_and(|value| {
        value
            .as_str()
            .map(|origin| !matches!(origin, "spotify" | "youtube" | "instagram"))
            .unwrap_or(true)
    }) {
        return false;
    }
    if record.get("coverFile").is_some_and(|value| {
        value
            .as_str()
            .map(|cover| {
                Path::new(cover).file_name().and_then(|name| name.to_str()) != Some(cover)
                    || cover.starts_with('.')
            })
            .unwrap_or(true)
    }) {
        return false;
    }
    if record.get("externalId").is_some_and(|value| {
        value
            .as_str()
            .map(|id| id.is_empty() || id.len() > 120 || id.contains('/') || id.contains('\\'))
            .unwrap_or(true)
    }) {
        return false;
    }
    if record.get("libraryId").is_some_and(|value| {
        value
            .as_str()
            .map(|id| !valid_library_id(id))
            .unwrap_or(true)
    }) {
        return false;
    }
    if record.get("previousFileNames").is_some_and(|value| {
        value
            .as_array()
            .map(|items| {
                items.len() > 50
                    || items.iter().any(|item| {
                        item.as_str()
                            .map(|name| {
                                name.is_empty()
                                    || name.starts_with('.')
                                    || Path::new(name).file_name().and_then(|part| part.to_str())
                                        != Some(name)
                            })
                            .unwrap_or(true)
                    })
            })
            .unwrap_or(true)
    }) {
        return false;
    }
    if record.get("previousLibraryIds").is_some_and(|value| {
        value
            .as_array()
            .map(|items| {
                items.len() > 50
                    || items.iter().any(|item| {
                        item.as_str()
                            .map(|id| !valid_library_id(id))
                            .unwrap_or(true)
                    })
            })
            .unwrap_or(true)
    }) {
        return false;
    }
    if record
        .get("podcast")
        .is_some_and(|value| value.as_bool() != Some(true))
        || record
            .get("video")
            .is_some_and(|value| value.as_bool() != Some(true))
    {
        return false;
    }
    if record.get("videoHeight").is_some_and(|value| {
        value
            .as_u64()
            .map(|height| !(100..=4320).contains(&height))
            .unwrap_or(true)
    }) {
        return false;
    }
    record
        .get("updatedAt")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite)
}

fn recorded_video_names(musics_dir: &Path) -> HashSet<String> {
    let Ok(contents) = std::fs::read_to_string(musics_dir.join(".turkify-meta.json")) else {
        return HashSet::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(contents.trim_start_matches('\u{feff}')) else {
        return HashSet::new();
    };
    let Some(record) = parsed.as_object() else {
        return HashSet::new();
    };
    record
        .iter()
        .filter(|(name, entry)| {
            !name.is_empty()
                && !name.starts_with('.')
                && Path::new(name).file_name().and_then(|part| part.to_str()) == Some(name.as_str())
                && !name
                    .chars()
                    .any(|character| character <= '\u{1f}' || character == '\u{7f}')
                && is_meta_entry(entry)
                && (entry.get("videoHeight").is_some() || entry.get("video").is_some())
        })
        .map(|(name, _)| name.clone())
        .collect()
}

pub fn musics_dir(_root: &Path) -> PathBuf {
    if let Some(override_dir) = env::var_os("TURKIFY_DATA_DIR") {
        let path = PathBuf::from(override_dir);
        if path.is_absolute() {
            return path.join("Musics");
        }
    }
    #[cfg(target_os = "macos")]
    return crate::macos_paths::musics_dir(
        &crate::home_dir(),
        env::var_os("TURKIFY_DATA_DIR")
            .map(PathBuf::from)
            .as_deref(),
    );
    #[cfg(all(unix, not(target_os = "macos")))]
    return crate::unix_data_dir().join("Musics");

    #[cfg(windows)]
    if let Some(profile) = env::var_os("USERPROFILE") {
        return PathBuf::from(profile).join("Music").join("Turkify");
    }
    #[cfg(windows)]
    {
        _root.join("Musics")
    }
}

pub async fn handle_media_request(
    request: &hyper::Request<hyper::body::Incoming>,
    root: &Path,
) -> Option<http::Response<ResponseBody>> {
    let head = request.method() == http::Method::HEAD;
    let requested = request
        .uri()
        .query()
        .and_then(|query| {
            url::form_urlencoded::parse(query.as_bytes())
                .find(|(key, _)| key == "f")
                .map(|(_, value)| value.trim().to_string())
        })
        .unwrap_or_default();
    if requested.is_empty() {
        return Some(json_response(
            StatusCode::BAD_REQUEST,
            "Dosya adı gerekli.",
            head,
        ));
    }
    if Path::new(&requested)
        .file_name()
        .and_then(|name| name.to_str())
        != Some(requested.as_str())
        || requested.starts_with('.')
    {
        return Some(json_response(
            StatusCode::BAD_REQUEST,
            "Geçersiz dosya adı.",
            head,
        ));
    }
    let extension = extension(&requested);
    let Some(mut content_type) = content_type(&extension) else {
        return Some(json_response(
            StatusCode::BAD_REQUEST,
            "Desteklenmeyen dosya türü.",
            head,
        ));
    };
    let data_root = musics_dir(root);
    if extension == ".webm" && recorded_video_names(&data_root).contains(&requested) {
        content_type = "video/webm";
    }
    let path = data_root.join(&requested);
    let Ok(metadata) = tokio::fs::metadata(&path).await else {
        return Some(json_response(
            StatusCode::NOT_FOUND,
            "Dosya bulunamadı.",
            head,
        ));
    };
    if !metadata.is_file() {
        return Some(json_response(
            StatusCode::NOT_FOUND,
            "Dosya bulunamadı.",
            head,
        ));
    }
    let size = metadata.len();
    let cache_control = if content_type.starts_with("image/") {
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
            return Some(response_with_headers(
                StatusCode::RANGE_NOT_SATISFIABLE,
                content_type,
                cache_control,
                None,
                Some(format!("bytes */{size}")),
                empty_body(),
            ));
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
        return Some(response_with_headers(
            status,
            content_type,
            cache_control,
            Some(0),
            content_range,
            empty_body(),
        ));
    }
    let Ok(mut file) = tokio::fs::File::open(&path).await else {
        return None;
    };
    if start > 0 {
        if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
            return None;
        }
    }
    let stream = tokio_util::io::ReaderStream::new(file.take(length));
    let body = StreamBody::new(stream.map(|chunk| {
        chunk
            .map(Frame::data)
            .map_err(|error| Box::new(error) as BodyError)
    }))
    .boxed_unsync();
    Some(response_with_headers(
        status,
        content_type,
        cache_control,
        Some(length),
        content_range,
        body,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_range_forms() {
        assert_eq!(
            parse_range("bytes=0-99", 1000),
            RangeResult::Partial { start: 0, end: 99 }
        );
        assert_eq!(
            parse_range("bytes=100-", 1000),
            RangeResult::Partial {
                start: 100,
                end: 999
            }
        );
        assert_eq!(
            parse_range("bytes=-100", 1000),
            RangeResult::Partial {
                start: 900,
                end: 999
            }
        );
        assert_eq!(
            parse_range("bytes=-100", 50),
            RangeResult::Partial { start: 0, end: 49 }
        );
        assert_eq!(
            parse_range("bytes=900-1000", 1000),
            RangeResult::Partial {
                start: 900,
                end: 999
            }
        );
    }

    #[test]
    fn rejects_unsatisfiable_ranges_but_ignores_malformed_ones() {
        assert_eq!(parse_range("bytes=1000-", 1000), RangeResult::Unsatisfiable);
        assert_eq!(parse_range("bytes=10-1", 1000), RangeResult::Unsatisfiable);
        assert_eq!(parse_range("bytes=0-", 0), RangeResult::Unsatisfiable);
        assert_eq!(parse_range("bytes=abc", 1000), RangeResult::Full);
        assert_eq!(parse_range("bytes=1-2-3", 1000), RangeResult::Full);
    }

    #[test]
    fn reads_video_names_only_from_valid_meta_entries() {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("media-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join(".turkify-meta.json"),
            r#"{
              "video.webm": {"title":"v","artist":"","album":"","video":true,"updatedAt":1},
              "height.webm": {"title":"h","artist":"","album":"","videoHeight":720,"updatedAt":1},
              "broken.webm": {"title":"b"},
              "audio.webm": {"title":"a","artist":"","album":"","updatedAt":1}
            }"#,
        )
        .unwrap();
        let names = recorded_video_names(&root);
        assert!(names.contains("video.webm"));
        assert!(names.contains("height.webm"));
        assert!(!names.contains("broken.webm"));
        assert!(!names.contains("audio.webm"));
        std::fs::remove_dir_all(root).unwrap();
    }
}
