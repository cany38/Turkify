use std::collections::HashSet;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use bytes::Bytes;
use http::header::HeaderValue;
use http::{Response, StatusCode};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use serde_json::{json, Map, Value};

use crate::file_lock::{acquire_file_lock, LockOwner};
use crate::media::{musics_dir, ResponseBody};

const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn response(status: StatusCode, value: Value, no_store: bool) -> Response<ResponseBody> {
    let body = serde_json::to_vec(&value).unwrap();
    let mut response = Response::new(
        Full::new(Bytes::from(body))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if no_store {
        response.headers_mut().insert(
            http::header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        );
    }
    response
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn slice_utf16(value: &str, cap: usize) -> String {
    if utf16_len(value) <= cap {
        return value.to_string();
    }
    let mut units = 0;
    value
        .chars()
        .take_while(|character| {
            units += character.len_utf16();
            units <= cap
        })
        .collect()
}

fn js_number(value: &Value) -> Option<Value> {
    let number = value.as_f64().filter(|number| number.is_finite())?;
    if number.fract() == 0.0 && number >= 0.0 && number <= MAX_SAFE_INTEGER as f64 {
        return Some(Value::from(number as u64));
    }
    if number.fract() == 0.0 && number < 0.0 && number >= -(MAX_SAFE_INTEGER as f64) {
        return Some(Value::from(number as i64));
    }
    serde_json::Number::from_f64(number).map(Value::Number)
}

fn clean_id_list(value: &Value, cap: usize) -> Vec<Value> {
    let Some(items) = value.as_array() else {
        return Vec::new();
    };
    let mut output = Vec::new();
    for item in items {
        let Some(raw) = item.as_str() else {
            continue;
        };
        if raw.starts_with("blob:") {
            continue;
        }
        let trimmed = raw.trim();
        if trimmed.is_empty() || utf16_len(trimmed) > 512 {
            continue;
        }
        output.push(Value::String(trimmed.to_string()));
        if output.len() >= usize::MAX {
            break;
        }
    }
    if output.len() > cap {
        output.drain(0..output.len() - cap);
    }
    output
}

fn sanitize_playlist_name(value: &str) -> String {
    let mut replaced = String::new();
    let mut forbidden = false;
    for character in value.chars() {
        if matches!(character, '\u{200b}'..='\u{200d}' | '\u{feff}') {
            continue;
        }
        let blocked = character <= '\u{1f}'
            || character == '\u{7f}'
            || matches!(
                character,
                '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            );
        if blocked {
            if !forbidden {
                replaced.push(' ');
            }
            forbidden = true;
        } else {
            replaced.push(character);
            forbidden = false;
        }
    }
    let mut cleaned = replaced
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|character| character == '.' || character == ' ')
        .to_string();
    if cleaned.is_empty() {
        return "Çalma Listesi".to_string();
    }
    let stem = cleaned
        .split('.')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if matches!(
        stem.as_str(),
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
    ) {
        cleaned.insert(0, '_');
    }
    if cleaned.chars().count() > 60 {
        cleaned = cleaned
            .chars()
            .take(60)
            .collect::<String>()
            .trim()
            .trim_end_matches(|character| character == '.' || character == ' ')
            .to_string();
    }
    if cleaned.is_empty() {
        "Çalma Listesi".to_string()
    } else {
        cleaned
    }
}

fn clean_imported_tracks(value: Option<&Value>) -> Option<Vec<Value>> {
    let items = value?.as_array()?;
    let mut output = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let Some(record) = item.as_object() else {
            continue;
        };
        let (Some(id), Some(title)) = (
            record.get("id").and_then(Value::as_str),
            record.get("title").and_then(Value::as_str),
        ) else {
            continue;
        };
        if !seen.insert(id.to_string()) {
            continue;
        }
        let source = if record.get("source").and_then(Value::as_str) == Some("youtube") {
            "youtube"
        } else {
            "spotify"
        };
        let mut base = Map::new();
        base.insert("id".into(), json!(id));
        base.insert("title".into(), json!(slice_utf16(title, 200)));
        base.insert(
            "artist".into(),
            json!(record
                .get("artist")
                .and_then(Value::as_str)
                .map(|value| slice_utf16(value, 200))
                .unwrap_or_else(|| "Bilinmeyen sanatçı".to_string())),
        );
        base.insert(
            "album".into(),
            json!(record
                .get("album")
                .and_then(Value::as_str)
                .map(|value| slice_utf16(value, 200))
                .unwrap_or_else(|| "Spotify".to_string())),
        );
        base.insert(
            "duration".into(),
            record
                .get("duration")
                .and_then(js_number)
                .unwrap_or_else(|| json!(0)),
        );
        base.insert(
            "cover".into(),
            json!(record
                .get("cover")
                .and_then(Value::as_str)
                .map(|value| slice_utf16(value, 2_000))
                .unwrap_or_else(|| "/covers/demo-01.svg".to_string())),
        );
        base.insert("source".into(), json!(source));
        if source == "youtube" {
            let Some(youtube_id) = record
                .get("youtubeId")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            else {
                continue;
            };
            base.insert("youtubeId".into(), json!(youtube_id));
            base.insert(
                "youtubeUrl".into(),
                json!(record
                    .get("youtubeUrl")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("https://www.youtube.com/watch?v={youtube_id}"))),
            );
            if let Some(local) = record.get("localTrackId").and_then(Value::as_str) {
                base.insert("localTrackId".into(), json!(local));
            }
            if record.get("podcast").and_then(Value::as_bool) == Some(true) {
                base.insert("podcast".into(), json!(true));
            }
        } else {
            let Some(spotify_id) = record
                .get("spotifyId")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            else {
                continue;
            };
            base.insert("spotifyId".into(), json!(spotify_id));
            base.insert(
                "spotifyUrl".into(),
                json!(record
                    .get("spotifyUrl")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("https://open.spotify.com/track/{spotify_id}"))),
            );
            if let Some(local) = record.get("localTrackId").and_then(Value::as_str) {
                base.insert("localTrackId".into(), json!(local));
            }
        }
        output.push(Value::Object(base));
    }
    if output.len() > 2_000 {
        output.drain(0..output.len() - 2_000);
    }
    if output.is_empty() {
        None
    } else {
        Some(output)
    }
}

fn clean_playlist(value: &Value) -> Option<Value> {
    let record = value.as_object()?;
    let raw_id = record.get("id").and_then(Value::as_str)?;
    if raw_id.trim().is_empty() || utf16_len(raw_id) > 512 {
        return None;
    }
    let track_ids = record.get("trackIds")?;
    if !track_ids.is_array() {
        return None;
    }
    let mut cleaned = Map::new();
    cleaned.insert("id".into(), json!(raw_id.trim()));
    cleaned.insert(
        "name".into(),
        json!(record
            .get("name")
            .and_then(Value::as_str)
            .map(sanitize_playlist_name)
            .unwrap_or_else(|| "Çalma Listesi".to_string())),
    );
    cleaned.insert(
        "trackIds".into(),
        Value::Array(clean_id_list(track_ids, 2_000)),
    );
    cleaned.insert(
        "createdAt".into(),
        record
            .get("createdAt")
            .and_then(js_number)
            .unwrap_or_else(|| json!(0)),
    );
    if let Some(imported) = clean_imported_tracks(record.get("importedTracks")) {
        cleaned.insert("importedTracks".into(), Value::Array(imported));
    }
    for key in ["spotifyId", "youtubeId"] {
        if let Some(id) = record
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| utf16_len(value) <= 512)
        {
            cleaned.insert(key.into(), json!(id));
        }
    }
    if let Some(cover) = record
        .get("cover")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && utf16_len(value) <= 2 * 1024 * 1024)
    {
        cleaned.insert("cover".into(), json!(cover));
    }
    Some(Value::Object(cleaned))
}

fn clean_external_tracks(value: Option<&Value>) -> Vec<Value> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut output = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        let Some(record) = item.as_object() else {
            continue;
        };
        let source = record.get("source").and_then(Value::as_str);
        if source != Some("spotify") && source != Some("youtube") {
            continue;
        }
        let (Some(raw_id), Some(title)) = (
            record.get("id").and_then(Value::as_str),
            record.get("title").and_then(Value::as_str),
        ) else {
            continue;
        };
        let id = raw_id.trim();
        if id.is_empty()
            || utf16_len(raw_id) > 200
            || title.is_empty()
            || !seen.insert(id.to_string())
        {
            continue;
        }
        let mut base = Map::new();
        base.insert("id".into(), json!(id));
        base.insert("title".into(), json!(slice_utf16(title, 200)));
        base.insert(
            "artist".into(),
            json!(record
                .get("artist")
                .and_then(Value::as_str)
                .map(|value| slice_utf16(value, 200))
                .unwrap_or_else(|| "Bilinmeyen sanatçı".to_string())),
        );
        base.insert(
            "album".into(),
            json!(record
                .get("album")
                .and_then(Value::as_str)
                .map(|value| slice_utf16(value, 200))
                .unwrap_or_default()),
        );
        base.insert(
            "duration".into(),
            record
                .get("duration")
                .and_then(js_number)
                .unwrap_or_else(|| json!(0)),
        );
        base.insert(
            "cover".into(),
            json!(record
                .get("cover")
                .and_then(Value::as_str)
                .map(|value| slice_utf16(value, 2_000))
                .unwrap_or_else(|| "/covers/demo-01.svg".to_string())),
        );
        base.insert("source".into(), json!(source));
        if source == Some("youtube") {
            let Some(video_id) = record
                .get("videoId")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
            else {
                continue;
            };
            base.insert("videoId".into(), json!(video_id));
            base.insert(
                "externalUrl".into(),
                json!(record
                    .get("externalUrl")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("https://www.youtube.com/watch?v={video_id}"))),
            );
            if record.get("podcast").and_then(Value::as_bool) == Some(true) {
                base.insert("podcast".into(), json!(true));
            }
        } else {
            base.insert(
                "externalUrl".into(),
                json!(record
                    .get("externalUrl")
                    .and_then(Value::as_str)
                    .unwrap_or_default()),
            );
            base.insert(
                "previewUrl".into(),
                record
                    .get("previewUrl")
                    .filter(|value| value.is_string())
                    .cloned()
                    .unwrap_or(Value::Null),
            );
        }
        output.push(Value::Object(base));
    }
    if output.len() > 2_000 {
        output.drain(0..output.len() - 2_000);
    }
    output
}

pub(crate) fn sanitize_library_state(input: &Value) -> Option<Value> {
    let record = input.as_object()?;
    if record
        .get("version")
        .is_some_and(|value| value.as_f64().map(|number| number != 1.0).unwrap_or(true))
    {
        return None;
    }
    let (Some(liked), Some(playlists), Some(removed)) = (
        record.get("likedIds"),
        record.get("playlists"),
        record.get("removedTrackIds"),
    ) else {
        return None;
    };
    if !liked.is_array() || !playlists.is_array() || !removed.is_array() {
        return None;
    }
    let playlists = playlists
        .as_array()
        .unwrap()
        .iter()
        .filter_map(clean_playlist)
        .collect::<Vec<_>>();
    let playlists = playlists
        .into_iter()
        .rev()
        .take(200)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>();
    Some(json!({
        "likedIds": clean_id_list(liked, 5_000),
        "playlists": playlists,
        "removedTrackIds": clean_id_list(removed, 5_000),
        "externalTracks": clean_external_tracks(record.get("externalTracks"))
    }))
}

#[derive(Debug)]
pub(crate) struct StoredRecord {
    pub(crate) state: Option<Value>,
    pub(crate) revision: u64,
}

fn revision(value: &Value, fallback: u64) -> u64 {
    value
        .as_object()
        .and_then(|record| record.get("revision"))
        .and_then(Value::as_f64)
        .filter(|number| {
            number.is_finite()
                && *number >= 0.0
                && number.fract() == 0.0
                && *number <= MAX_SAFE_INTEGER as f64
        })
        .map(|number| number as u64)
        .unwrap_or(fallback)
}

fn parse_json(bytes: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(bytes);
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

pub(crate) fn read_record(musics: &Path) -> io::Result<StoredRecord> {
    let target = musics.join(".turkify-library.json");
    let bytes = match fs::read(&target) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(StoredRecord {
                state: None,
                revision: 0,
            });
        }
        Err(error) => return Err(error),
    };
    let text = String::from_utf8_lossy(&bytes);
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if !trimmed.is_empty() {
        if let Some(parsed) = parse_json(&bytes) {
            return Ok(StoredRecord {
                state: sanitize_library_state(&parsed),
                revision: revision(&parsed, 0),
            });
        }
    }
    let backup = target.with_file_name(".turkify-library.json.bak");
    if let Ok(backup_bytes) = fs::read(&backup) {
        if let Some(parsed) = parse_json(&backup_bytes) {
            if let Some(state) = sanitize_library_state(&parsed) {
                // Read-only on purpose: GET runs without the library lock, and
                // writing the backup over the target here could land after a
                // locked PUT and roll it back. The next locked write replaces
                // the broken target atomically.
                let revision = revision(&parsed, 1);
                return Ok(StoredRecord {
                    state: Some(state),
                    revision,
                });
            }
        }
    }
    Ok(StoredRecord {
        state: None,
        revision: 0,
    })
}

fn temporary_path(target: &Path, suffix: &str) -> PathBuf {
    target.with_file_name(format!(
        "{}{}.tmp-{}-{}",
        target.file_name().unwrap_or_default().to_string_lossy(),
        suffix,
        std::process::id(),
        uuid::Uuid::new_v4()
    ))
}

fn write_state(musics: &Path, input: &Value, revision: u64) -> io::Result<Option<Value>> {
    let Some(state) = sanitize_library_state(input) else {
        return Ok(None);
    };
    fs::create_dir_all(musics)?;
    let target = musics.join(".turkify-library.json");
    let mut payload = state.as_object().unwrap().clone();
    payload.insert("version".into(), json!(1));
    payload.insert("revision".into(), json!(revision));
    let temporary = temporary_path(&target, "");
    let data = serde_json::to_vec(&Value::Object(payload))?;
    let mut file = fs::File::create(&temporary)?;
    let result: io::Result<()> = (|| {
        file.write_all(&data)?;
        file.sync_all()?;
        if let Ok(existing) = fs::read(&target) {
            let text = String::from_utf8_lossy(&existing);
            if !text.trim().is_empty() && parse_json(&existing).is_some() {
                let backup = target.with_file_name(".turkify-library.json.bak");
                let backup_temporary = temporary_path(&backup, "");
                if fs::write(&backup_temporary, &existing).is_ok() {
                    let _ = fs::rename(&backup_temporary, &backup);
                }
            }
        }
        fs::rename(&temporary, &target)?;
        Ok(())
    })();
    let _ = fs::remove_file(&temporary);
    result?;
    Ok(Some(state))
}

pub(crate) fn read_library_for_transfer(musics: &Path) -> Value {
    read_record(musics)
        .ok()
        .and_then(|record| record.state)
        .unwrap_or(Value::Null)
}

pub(crate) fn write_library_for_transfer(
    musics: &Path,
    input: &Value,
) -> io::Result<Option<Value>> {
    let _guard = acquire_file_lock(
        &musics.join(".turkify-library.json"),
        LockOwner::Rust,
        Duration::from_secs(10),
    )?;
    let revision = read_record(musics)?.revision + 1;
    write_state(musics, input, revision)
}

fn put_inner(musics: &Path, base_revision: Option<f64>, input: &Value) -> Response<ResponseBody> {
    let result = (|| -> io::Result<Response<ResponseBody>> {
        let _guard = acquire_file_lock(
            &musics.join(".turkify-library.json"),
            LockOwner::Rust,
            Duration::from_secs(10),
        )?;
        let current = read_record(musics)?;
        if base_revision.is_some_and(|base| base != current.revision as f64) {
            return Ok(response(
                StatusCode::CONFLICT,
                json!({
                    "code": "LIBRARY_CONFLICT",
                    "state": current.state,
                    "revision": current.revision
                }),
                true,
            ));
        }
        let next_revision = current.revision + 1;
        match write_state(musics, input, next_revision)? {
            Some(state) => Ok(response(
                StatusCode::OK,
                json!({"state": state, "revision": next_revision}),
                true,
            )),
            None => Ok(response(
                StatusCode::BAD_REQUEST,
                json!({"error": "Gecersiz kutuphane kaydi."}),
                false,
            )),
        }
    })();
    result.unwrap_or_else(|_| {
        response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"error": "Kutuphane dosyasi okunamadi."}),
            true,
        )
    })
}

pub async fn handle_library_put(
    request: hyper::Request<Incoming>,
    root: &Path,
) -> Response<ResponseBody> {
    if request
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .is_some_and(|length| length > MAX_BODY_BYTES as u64)
    {
        return response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({"error": "Istek govdesi cok buyuk."}),
            false,
        );
    }
    let mut bytes = Vec::new();
    let mut body = request.into_body();
    loop {
        match body.frame().await {
            Some(Ok(frame)) => {
                if let Ok(data) = frame.into_data() {
                    if bytes.len().saturating_add(data.len()) > MAX_BODY_BYTES {
                        return response(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            json!({"error": "Istek govdesi cok buyuk."}),
                            false,
                        );
                    }
                    bytes.extend_from_slice(&data);
                }
            }
            Some(Err(_)) => {
                return response(
                    StatusCode::BAD_REQUEST,
                    json!({"error": "Gecersiz istek govdesi."}),
                    false,
                );
            }
            None => break,
        }
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
        return response(
            StatusCode::BAD_REQUEST,
            json!({"error": "Gecersiz istek govdesi."}),
            false,
        );
    };
    let empty = Map::new();
    let record = parsed.as_object().unwrap_or(&empty);
    let base_revision = record.get("baseRevision").and_then(Value::as_f64);
    let input = record.get("state").cloned().unwrap_or(Value::Null);
    put_inner(&musics_dir(root), base_revision, &input)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_library_content_before_writing() {
        let cleaned = sanitize_library_state(&json!({
            "version": 1,
            "likedIds": [" disk-1 ", "blob:x", 4],
            "playlists": [{
                "id": " p1 ",
                "name": "  Liste   Adı  ",
                "trackIds": [" disk-1 "],
                "createdAt": "bad",
                "importedTracks": [{"id":"sp","title":"Song","spotifyId":"sp"}]
            }],
            "removedTrackIds": [],
            "externalTracks": [{"id":" yt ","title":"Video","source":"youtube","videoId":"yt"}]
        }))
        .unwrap();
        assert_eq!(cleaned["likedIds"], json!(["disk-1"]));
        assert_eq!(cleaned["playlists"][0]["id"], "p1");
        assert_eq!(cleaned["playlists"][0]["name"], "Liste Adı");
        assert_eq!(cleaned["playlists"][0]["createdAt"], 0);
        assert_eq!(cleaned["externalTracks"][0]["id"], "yt");
    }

    #[test]
    fn invalid_state_is_rejected() {
        assert!(sanitize_library_state(&json!({"likedIds": []})).is_none());
        assert!(sanitize_library_state(&Value::Null).is_none());
    }

    #[test]
    fn backup_recovery_on_read_never_writes_the_target() {
        let musics = std::env::temp_dir().join(format!(
            "turkify-library-read-only-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&musics).unwrap();
        let target = musics.join(".turkify-library.json");
        fs::write(&target, "{broken").unwrap();
        fs::write(
            musics.join(".turkify-library.json.bak"),
            r#"{"version":1,"revision":4,"likedIds":["a"],"playlists":[],"removedTrackIds":[],"externalTracks":[]}"#,
        )
        .unwrap();

        let record = read_record(&musics).unwrap();
        assert_eq!(record.revision, 4);
        assert_eq!(record.state.unwrap()["likedIds"], json!(["a"]));
        // GET runs without the lock; only a locked write may touch the file.
        assert_eq!(fs::read_to_string(&target).unwrap(), "{broken");
        let _ = fs::remove_dir_all(musics);
    }
}
