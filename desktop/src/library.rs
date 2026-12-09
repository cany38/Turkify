use std::path::Path;

use bytes::Bytes;
use http::header::HeaderValue;
use http::{Response, StatusCode};
use http_body_util::{BodyExt, Full};
use serde_json::{json, Value};

use crate::media::ResponseBody;

fn json_response(status: StatusCode, value: Value) -> Response<ResponseBody> {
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
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    response
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn js_number_canonical(value: &Value) -> bool {
    const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
    if let Some(integer) = value.as_u64() {
        return integer <= MAX_SAFE_INTEGER;
    }
    if let Some(integer) = value.as_i64() {
        return integer.unsigned_abs() <= MAX_SAFE_INTEGER;
    }
    value.is_number()
}

fn valid_id(value: &str) -> bool {
    !value.starts_with("blob:")
        && value.trim() == value
        && !value.is_empty()
        && utf16_len(value) <= 512
}

fn canonical_id_list(value: &Value, cap: usize) -> bool {
    value.as_array().is_some_and(|items| {
        items.len() <= cap
            && items
                .iter()
                .all(|item| item.as_str().map(valid_id).unwrap_or(false))
    })
}

fn sanitize_playlist_name(value: &str) -> String {
    let mut replaced = String::new();
    let mut in_forbidden = false;
    for character in value.chars() {
        if matches!(character, '\u{200b}'..='\u{200d}' | '\u{feff}') {
            continue;
        }
        let forbidden = character <= '\u{1f}'
            || character == '\u{7f}'
            || matches!(
                character,
                '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            );
        if forbidden {
            if !in_forbidden {
                replaced.push(' ');
            }
            in_forbidden = true;
        } else {
            replaced.push(character);
            in_forbidden = false;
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

fn only_fields(value: &serde_json::Map<String, Value>, allowed: &[&str]) -> bool {
    value
        .keys()
        .all(|key| allowed.iter().any(|allowed| key == allowed))
}

fn canonical_imported_tracks(value: Option<&Value>) -> bool {
    let Some(value) = value else {
        return true;
    };
    let Some(items) = value.as_array() else {
        return false;
    };
    if items.is_empty() || items.len() > 2_000 {
        return false;
    }
    let mut seen = std::collections::HashSet::new();
    items.iter().all(|item| {
        let Some(record) = item.as_object() else {
            return false;
        };
        if !only_fields(
            record,
            &[
                "id",
                "title",
                "artist",
                "album",
                "duration",
                "cover",
                "source",
                "youtubeId",
                "youtubeUrl",
                "spotifyId",
                "spotifyUrl",
                "localTrackId",
                "podcast",
            ],
        ) {
            return false;
        }
        let Some(id) = record.get("id").and_then(Value::as_str) else {
            return false;
        };
        if !seen.insert(id.to_string()) {
            return false;
        }
        let base_valid = record
            .get("title")
            .and_then(Value::as_str)
            .is_some_and(|value| utf16_len(value) <= 200)
            && record
                .get("artist")
                .and_then(Value::as_str)
                .is_some_and(|value| utf16_len(value) <= 200)
            && record
                .get("album")
                .and_then(Value::as_str)
                .is_some_and(|value| utf16_len(value) <= 200)
            && record.get("duration").is_some_and(js_number_canonical)
            && record
                .get("cover")
                .and_then(Value::as_str)
                .is_some_and(|value| utf16_len(value) <= 2_000)
            && record
                .get("localTrackId")
                .map(|value| value.is_string())
                .unwrap_or(true);
        if !base_valid {
            return false;
        }
        match record.get("source").and_then(Value::as_str) {
            Some("youtube") => {
                record
                    .get("youtubeId")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty())
                    && record.get("youtubeUrl").is_some_and(Value::is_string)
                    && record.get("spotifyId").is_none()
                    && record.get("spotifyUrl").is_none()
                    && record
                        .get("podcast")
                        .map(|value| value.as_bool() == Some(true))
                        .unwrap_or(true)
            }
            Some("spotify") => {
                record
                    .get("spotifyId")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty())
                    && record.get("spotifyUrl").is_some_and(Value::is_string)
                    && record.get("youtubeId").is_none()
                    && record.get("youtubeUrl").is_none()
                    && record.get("podcast").is_none()
            }
            _ => false,
        }
    })
}

fn canonical_playlist(value: &Value) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    if !only_fields(
        record,
        &[
            "id",
            "name",
            "trackIds",
            "createdAt",
            "importedTracks",
            "spotifyId",
            "youtubeId",
            "cover",
        ],
    ) {
        return false;
    }
    record
        .get("id")
        .and_then(Value::as_str)
        .map(valid_id)
        .unwrap_or(false)
        && record
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| sanitize_playlist_name(name) == name)
        && canonical_id_list(record.get("trackIds").unwrap_or(&Value::Null), 2_000)
        && record.get("createdAt").is_some_and(js_number_canonical)
        && canonical_imported_tracks(record.get("importedTracks"))
        && ["spotifyId", "youtubeId"].iter().all(|key| {
            record
                .get(*key)
                .map(|value| value.as_str().is_some_and(|value| utf16_len(value) <= 512))
                .unwrap_or(true)
        })
        && record
            .get("cover")
            .map(|value| {
                value
                    .as_str()
                    .is_some_and(|value| !value.is_empty() && utf16_len(value) <= 2 * 1024 * 1024)
            })
            .unwrap_or(true)
}

fn canonical_external_tracks(value: Option<&Value>) -> Option<Value> {
    let Some(value) = value else {
        return Some(Value::Array(Vec::new()));
    };
    let items = value.as_array()?;
    if items.len() > 2_000 {
        return None;
    }
    let mut seen = std::collections::HashSet::new();
    let valid = items.iter().all(|item| {
        let Some(record) = item.as_object() else {
            return false;
        };
        if !only_fields(
            record,
            &[
                "id",
                "title",
                "artist",
                "album",
                "duration",
                "cover",
                "source",
                "videoId",
                "externalUrl",
                "podcast",
                "previewUrl",
            ],
        ) {
            return false;
        }
        let Some(id) = record.get("id").and_then(Value::as_str) else {
            return false;
        };
        if id.trim() != id || id.is_empty() || utf16_len(id) > 200 || !seen.insert(id.to_string()) {
            return false;
        }
        let base_valid = record
            .get("title")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty() && utf16_len(value) <= 200)
            && record
                .get("artist")
                .and_then(Value::as_str)
                .is_some_and(|value| utf16_len(value) <= 200)
            && record
                .get("album")
                .and_then(Value::as_str)
                .is_some_and(|value| utf16_len(value) <= 200)
            && record.get("duration").is_some_and(js_number_canonical)
            && record
                .get("cover")
                .and_then(Value::as_str)
                .is_some_and(|value| utf16_len(value) <= 2_000)
            && record.get("externalUrl").is_some_and(Value::is_string);
        if !base_valid {
            return false;
        }
        match record.get("source").and_then(Value::as_str) {
            Some("youtube") => {
                record
                    .get("videoId")
                    .and_then(Value::as_str)
                    .is_some_and(|value| !value.is_empty())
                    && record.get("previewUrl").is_none()
                    && record
                        .get("podcast")
                        .map(|value| value.as_bool() == Some(true))
                        .unwrap_or(true)
            }
            Some("spotify") => {
                record.get("videoId").is_none()
                    && record.get("podcast").is_none()
                    && record
                        .get("previewUrl")
                        .is_some_and(|value| value.is_string() || value.is_null())
            }
            _ => false,
        }
    });
    valid.then(|| value.clone())
}

enum StateCheck {
    Canonical(Value),
    Invalid,
    Noncanonical,
}

fn check_state(parsed: &Value) -> StateCheck {
    let Some(record) = parsed.as_object() else {
        return StateCheck::Invalid;
    };
    if record
        .get("version")
        .is_some_and(|value| value.as_f64().map(|value| value != 1.0).unwrap_or(true))
    {
        return StateCheck::Invalid;
    }
    if !only_fields(
        record,
        &[
            "likedIds",
            "playlists",
            "removedTrackIds",
            "externalTracks",
            "version",
            "revision",
        ],
    ) {
        return StateCheck::Noncanonical;
    }
    let (Some(liked), Some(playlists), Some(removed)) = (
        record.get("likedIds"),
        record.get("playlists"),
        record.get("removedTrackIds"),
    ) else {
        return StateCheck::Invalid;
    };
    if !liked.is_array() || !playlists.is_array() || !removed.is_array() {
        return StateCheck::Invalid;
    }
    if !canonical_id_list(liked, 5_000) || !canonical_id_list(removed, 5_000) {
        return StateCheck::Noncanonical;
    }
    let Some(playlist_items) = playlists.as_array() else {
        return StateCheck::Invalid;
    };
    if playlist_items.len() > 200 || !playlist_items.iter().all(canonical_playlist) {
        return StateCheck::Noncanonical;
    }
    let Some(external) = canonical_external_tracks(record.get("externalTracks")) else {
        return StateCheck::Noncanonical;
    };
    StateCheck::Canonical(json!({
        "likedIds": liked,
        "playlists": playlists,
        "removedTrackIds": removed,
        "externalTracks": external
    }))
}

pub fn share_library_state(root: &Path) -> Value {
    let path = crate::media::musics_dir(root).join(".turkify-library.json");
    let Ok(bytes) = std::fs::read(&path) else {
        return Value::Null;
    };
    let text = String::from_utf8_lossy(&bytes);
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return Value::Null;
    }
    let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
        return Value::Null;
    };
    match check_state(&parsed) {
        StateCheck::Canonical(state) => state,
        _ => crate::library_write::sanitize_library_state(&parsed).unwrap_or(Value::Null),
    }
}

pub fn handle_library_request(root: &Path) -> Option<Response<ResponseBody>> {
    // Next'siz AUTO'da da canonical, noncanonical ve .bak kurtarma yanıtları aynı kalır.
    match crate::library_write::read_record(&crate::media::musics_dir(root)) {
        Ok(record) => Some(json_response(
            StatusCode::OK,
            json!({"state": record.state, "revision": record.revision}),
        )),
        Err(_) => Some(json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"error": "Kutuphane dosyasi okunamadi."}),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn test_root(name: &str) -> PathBuf {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("library-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Musics")).unwrap();
        root
    }

    async fn body_json(response: Response<ResponseBody>) -> Value {
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn missing_library_is_an_empty_read_without_node() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = test_root("missing");
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        let response = handle_library_request(&root).expect("missing file is a safe Rust read");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_json(response).await,
            json!({"state": null, "revision": 0})
        );
        std::env::remove_var("TURKIFY_DATA_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn canonical_library_keeps_state_and_revision() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = test_root("canonical");
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        std::fs::write(
            root.join("Musics").join(".turkify-library.json"),
            r#"{"version":1,"revision":7,"likedIds":["disk-1"],"playlists":[{"id":"p1","name":"Türkçe Liste","trackIds":["disk-1"],"createdAt":123.5}],"removedTrackIds":[],"externalTracks":[]}"#,
        )
        .unwrap();
        let response = handle_library_request(&root).expect("canonical file is a safe Rust read");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_json(response).await,
            json!({
                "state": {
                    "likedIds": ["disk-1"],
                    "playlists": [{"id":"p1","name":"Türkçe Liste","trackIds":["disk-1"],"createdAt":123.5}],
                    "removedTrackIds": [],
                    "externalTracks": []
                },
                "revision": 7
            })
        );
        std::env::remove_var("TURKIFY_DATA_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn noncanonical_and_malformed_files_use_rust_record() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = test_root("fallback");
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        let path = crate::media::musics_dir(&root).join(".turkify-library.json");
        std::fs::write(
            &path,
            r#"{"likedIds":[" disk-1 "],"playlists":[],"removedTrackIds":[]}"#,
        )
        .unwrap();
        let response =
            handle_library_request(&root).expect("noncanonical file is sanitized in Rust");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_json(response).await,
            json!({
                "state": {"likedIds": ["disk-1"], "playlists": [], "removedTrackIds": [], "externalTracks": []},
                "revision": 0
            })
        );

        std::fs::write(&path, "{broken").unwrap();
        let response = handle_library_request(&root).expect("malformed file is a safe Rust read");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_json(response).await,
            json!({"state": null, "revision": 0})
        );
        std::env::remove_var("TURKIFY_DATA_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }
}
