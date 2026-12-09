use std::fs;
use std::path::Path;

use bytes::Bytes;
use http::header::HeaderValue;
use http::{Response, StatusCode};
use http_body_util::{BodyExt, Full};
use serde_json::{json, Value};

use crate::media::{content_type, musics_dir, ResponseBody};
use crate::track_meta::{read_track_meta, remove_track_meta_entry};
use crate::transfer_peer::safe_cover_name;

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
    response
}

pub fn delete_named_file(root: &Path, raw_name: &str) -> Response<ResponseBody> {
    let file_name = raw_name.trim();
    if file_name.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "Dosya adı gerekli."}),
        );
    }
    if Path::new(file_name)
        .file_name()
        .and_then(|name| name.to_str())
        != Some(file_name)
        || file_name.starts_with('.')
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "Geçersiz dosya adı."}),
        );
    }
    let extension = Path::new(file_name)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()).to_lowercase())
        .unwrap_or_default();
    let Some(media_type) = content_type(&extension) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "Desteklenmeyen dosya türü."}),
        );
    };
    if media_type.starts_with("image/") {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "Desteklenmeyen dosya türü."}),
        );
    }
    let musics = musics_dir(root);
    let target = musics.join(file_name);
    match fs::metadata(&target) {
        Ok(metadata) if metadata.is_file() => {}
        _ => {
            return json_response(StatusCode::NOT_FOUND, json!({"error": "Dosya bulunamadı."}));
        }
    }
    let meta = read_track_meta(&musics);
    let cover = meta
        .get(file_name)
        .and_then(|entry| entry.get("coverFile"))
        .and_then(Value::as_str)
        // Metadata is editable on disk: only a plain image name is ever
        // unlinked as a cover, never another track's audio or a path.
        .filter(|cover| {
            safe_cover_name(cover).as_deref() == Some(*cover)
                && !cover.eq_ignore_ascii_case(file_name)
        })
        .map(str::to_string);
    let shared_cover = cover.as_ref().is_some_and(|cover| {
        meta.iter().any(|(name, entry)| {
            name != file_name
                && entry
                    .get("coverFile")
                    .and_then(Value::as_str)
                    .is_some_and(|other| other.to_lowercase() == cover.to_lowercase())
        })
    });
    if let Err(error) = fs::remove_file(&target) {
        let message = error.to_string();
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error": format!("Silinemedi: {}", message.chars().take(200).collect::<String>())}),
        );
    }
    if let Some(cover) = cover {
        if !shared_cover {
            let _ = fs::remove_file(musics.join(cover));
        }
    }
    remove_track_meta_entry(&musics, file_name);
    json_response(StatusCode::OK, json!({"deleted": true}))
}

pub async fn handle_media_delete(
    request: hyper::Request<hyper::body::Incoming>,
    root: &Path,
) -> Response<ResponseBody> {
    let host = request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    if request
        .headers()
        .get(http::header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|origin| {
            origin != format!("http://{host}") && origin != format!("https://{host}")
        })
    {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({"error": "Yetkisiz CSRF isteği."}),
        );
    }
    let Ok(body) = request.into_body().collect().await else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "Geçersiz istek gövdesi."}),
        );
    };
    let Ok(parsed) = serde_json::from_slice::<Value>(&body.to_bytes()) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error": "Geçersiz istek gövdesi."}),
        );
    };
    let file_name = parsed
        .as_object()
        .and_then(|record| record.get("fileName"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    delete_named_file(root, file_name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn root(name: &str) -> PathBuf {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("media-delete-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Musics")).unwrap();
        root
    }

    #[test]
    fn shared_cover_survives_until_the_last_record_is_deleted() {
        let root = root("shared");
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        let musics = root.join("Musics");
        std::fs::write(musics.join("a.mp3"), b"a").unwrap();
        std::fs::write(musics.join("b.mp3"), b"b").unwrap();
        std::fs::write(musics.join("shared.jpg"), b"cover").unwrap();
        std::fs::write(
            musics.join(".turkify-meta.json"),
            r#"{
              "a.mp3":{"title":"a","artist":"","album":"","coverFile":"shared.jpg","updatedAt":1},
              "b.mp3":{"title":"b","artist":"","album":"","coverFile":"shared.jpg","updatedAt":1}
            }"#,
        )
        .unwrap();
        assert_eq!(delete_named_file(&root, "a.mp3").status(), StatusCode::OK);
        assert!(!musics.join("a.mp3").exists());
        assert!(musics.join("shared.jpg").exists());
        assert_eq!(delete_named_file(&root, "b.mp3").status(), StatusCode::OK);
        assert!(!musics.join("shared.jpg").exists());
        let meta = std::fs::read_to_string(musics.join(".turkify-meta.json")).unwrap();
        assert_eq!(meta, "{}");
        std::env::remove_var("TURKIFY_DATA_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unsafe_cover_names_in_meta_are_never_unlinked() {
        let root = root("unsafe-cover");
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        let musics = root.join("Musics");
        std::fs::write(musics.join("a.mp3"), b"a").unwrap();
        std::fs::write(musics.join("b.mp3"), b"b").unwrap();
        std::fs::write(musics.join("c.mp3"), b"c").unwrap();
        std::fs::write(musics.join("victim.mp3"), b"victim").unwrap();
        std::fs::write(musics.join("notes.txt"), b"notes").unwrap();
        std::fs::write(root.join("outside.jpg"), b"outside").unwrap();
        std::fs::write(
            musics.join(".turkify-meta.json"),
            r#"{
              "a.mp3":{"title":"a","artist":"","album":"","coverFile":"victim.mp3","updatedAt":1},
              "b.mp3":{"title":"b","artist":"","album":"","coverFile":"notes.txt","updatedAt":1},
              "c.mp3":{"title":"c","artist":"","album":"","coverFile":"../outside.jpg","updatedAt":1}
            }"#,
        )
        .unwrap();
        for name in ["a.mp3", "b.mp3", "c.mp3"] {
            assert_eq!(delete_named_file(&root, name).status(), StatusCode::OK);
            assert!(!musics.join(name).exists());
        }
        assert!(musics.join("victim.mp3").exists());
        assert!(musics.join("notes.txt").exists());
        assert!(root.join("outside.jpg").exists());
        std::env::remove_var("TURKIFY_DATA_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn missing_files_and_invalid_names_do_not_touch_disk() {
        let root = root("missing");
        let musics = root.join("Musics");
        std::fs::write(musics.join("sentinel.mp3"), b"sentinel").unwrap();
        assert_eq!(
            delete_named_file(&root, "missing.mp3").status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            delete_named_file(&root, "../x.mp3").status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            delete_named_file(&root, "x.txt").status(),
            StatusCode::BAD_REQUEST
        );
        assert!(musics.join("sentinel.mp3").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn corrupt_meta_is_preserved_while_media_is_deleted() {
        let root = root("corrupt");
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        let musics = root.join("Musics");
        std::fs::write(musics.join("a.mp3"), b"a").unwrap();
        std::fs::write(musics.join(".turkify-meta.json"), "{broken").unwrap();
        assert_eq!(delete_named_file(&root, "a.mp3").status(), StatusCode::OK);
        assert!(!musics.join("a.mp3").exists());
        assert_eq!(
            std::fs::read_to_string(musics.join(".turkify-meta.json")).unwrap(),
            "{broken"
        );
        std::env::remove_var("TURKIFY_DATA_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }
}
