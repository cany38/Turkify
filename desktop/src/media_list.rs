use std::path::{Path, PathBuf};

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
    response
}

fn ensure_track_library_ids(musics: &Path) -> crate::track_meta::TrackMetaMap {
    let result = (|| -> std::io::Result<crate::track_meta::TrackMetaMap> {
        let _guard = crate::file_lock::acquire_file_lock(
            &musics.join(".turkify-meta.json"),
            crate::file_lock::LockOwner::Rust,
            std::time::Duration::from_secs(10),
        )?;
        let Some(mut record) = crate::track_meta::read_track_meta_raw(musics) else {
            return Ok(crate::track_meta::TrackMetaMap::new());
        };
        let mut changed = false;
        for value in record.values_mut() {
            if !crate::media::is_meta_entry(value) {
                continue;
            }
            let has_id = value
                .get("libraryId")
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty());
            let has_origin = value.get("origin").is_some();
            let has_external = value.get("externalId").is_some();
            if !has_id && has_origin && has_external {
                value.as_object_mut().unwrap().insert(
                    "libraryId".into(),
                    Value::String(uuid::Uuid::new_v4().to_string()),
                );
                changed = true;
            }
        }
        if changed {
            crate::track_meta::write_track_meta(musics, &record)?;
        }
        Ok(crate::track_meta::read_track_meta(musics))
    })();
    result.unwrap_or_else(|_| crate::track_meta::read_track_meta(musics))
}

fn prune_orphaned_track_data(musics: &Path) {
    let result = (|| -> std::io::Result<()> {
        let _guard = crate::file_lock::acquire_file_lock(
            &musics.join(".turkify-meta.json"),
            crate::file_lock::LockOwner::Rust,
            std::time::Duration::from_secs(10),
        )?;
        let entries = match std::fs::read_dir(musics) {
            Ok(entries) => entries
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect::<Vec<_>>(),
            Err(_) => return Ok(()),
        };
        let present = entries
            .iter()
            .cloned()
            .collect::<std::collections::HashSet<_>>();
        let audio_stems = entries
            .iter()
            .filter(|name| !name.starts_with('.'))
            .filter_map(|name| {
                let extension = Path::new(name)
                    .extension()?
                    .to_string_lossy()
                    .to_lowercase();
                if matches!(extension.as_str(), "jpg" | "jpeg" | "png" | "webp") {
                    None
                } else {
                    Some(
                        Path::new(name)
                            .file_stem()?
                            .to_string_lossy()
                            .to_lowercase(),
                    )
                }
            })
            .collect::<std::collections::HashSet<_>>();
        let Some(first) = crate::track_meta::read_track_meta_raw(musics) else {
            return Ok(());
        };
        let dead = first
            .keys()
            .filter(|key| !present.contains(*key))
            .cloned()
            .collect::<Vec<_>>();
        let Some(mut fresh) = crate::track_meta::read_track_meta_raw(musics) else {
            return Ok(());
        };
        let mut removed_meta = 0;
        for key in dead {
            if fresh.contains_key(&key) && !musics.join(&key).is_file() {
                fresh.remove(&key);
                removed_meta += 1;
            }
        }
        let referenced = fresh
            .values()
            .filter_map(|value| value.get("coverFile").and_then(Value::as_str))
            .filter(|value| !value.is_empty())
            .collect::<std::collections::HashSet<_>>();
        for name in entries {
            if name.starts_with('.') {
                continue;
            }
            let extension = Path::new(&name)
                .extension()
                .map(|value| value.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if !matches!(extension.as_str(), "jpg" | "jpeg" | "png" | "webp") {
                continue;
            }
            if referenced.contains(name.as_str()) {
                continue;
            }
            let stem = Path::new(&name)
                .file_stem()
                .map(|value| value.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if audio_stems.contains(&stem) {
                continue;
            }
            let path = musics.join(&name);
            let Ok(metadata) = std::fs::metadata(&path) else {
                continue;
            };
            if !metadata.is_file()
                || metadata
                    .modified()
                    .ok()
                    .and_then(|time| time.elapsed().ok())
                    .map(|age| age < std::time::Duration::from_secs(300))
                    .unwrap_or(true)
            {
                continue;
            }
            let _ = std::fs::remove_file(path);
        }
        if removed_meta > 0 {
            let _ = crate::track_meta::write_track_meta(musics, &fresh);
        }
        Ok(())
    })();
    let _ = result;
}

fn migration_legacy_names(musics: &Path) -> std::collections::HashMap<String, Vec<String>> {
    let Ok(bytes) = std::fs::read(musics.join(".turkify-codec-migration.json")) else {
        return Default::default();
    };
    let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else {
        return Default::default();
    };
    let mut output: std::collections::HashMap<String, Vec<String>> = Default::default();
    for track in parsed
        .get("tracks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let state = track.get("state").and_then(Value::as_str);
        if state != Some("completed") && state != Some("metadata_committed") {
            continue;
        }
        let (Some(id), Some(old_name)) = (
            track.get("libraryId").and_then(Value::as_str),
            track.get("oldFileName").and_then(Value::as_str),
        ) else {
            continue;
        };
        let names = output.entry(id.to_string()).or_default();
        if !names.iter().any(|name| name == old_name) {
            names.push(old_name.to_string());
        }
    }
    output
}

fn modified_at(metadata: &std::fs::Metadata) -> f64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn js_number(value: f64) -> Value {
    if value.fract() == 0.0 && value >= 0.0 && value <= 9_007_199_254_740_991.0 {
        return Value::from(value as u64);
    }
    if value.fract() == 0.0 && value < 0.0 && value >= -9_007_199_254_740_991.0 {
        return Value::from(value as i64);
    }
    serde_json::Number::from_f64(value)
        .map(Value::Number)
        .unwrap_or_else(|| Value::from(0))
}

fn parse_filename(file_name: &str) -> (String, String, String) {
    let raw_stem = Path::new(file_name)
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    let decoded = if raw_stem.contains('%') {
        percent_encoding::percent_decode_str(&raw_stem)
            .decode_utf8()
            .map(|value| value.into_owned())
            .unwrap_or(raw_stem.clone())
    } else {
        raw_stem
    };
    let mut stem = decoded
        .replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let digits = stem.chars().take_while(char::is_ascii_digit).count();
    if (1..=3).contains(&digits) {
        let remainder = &stem[digits..];
        let separators = remainder
            .chars()
            .take_while(|character| {
                character.is_whitespace() || matches!(character, '.' | '_' | '-')
            })
            .count();
        if separators > 0 && remainder[separators..].trim() != "" {
            stem = remainder[separators..].trim().to_string();
        }
    }
    let parts = stem.split(" - ").collect::<Vec<_>>();
    if parts.len() >= 3 {
        let title = parts[2..].join(" - ").trim().to_string();
        return (
            parts[0].trim().to_string(),
            parts[1].trim().to_string(),
            if title.is_empty() { stem } else { title },
        );
    }
    if parts.len() == 2 {
        let title = parts[1].trim().to_string();
        return (
            parts[0].trim().to_string(),
            String::new(),
            if title.is_empty() { stem } else { title },
        );
    }
    (
        String::new(),
        String::new(),
        if stem.is_empty() {
            "Bilinmeyen Parça".to_string()
        } else {
            stem
        },
    )
}

fn wav_duration(path: &Path) -> Option<f64> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut offset = 12;
    let mut byte_rate = None;
    let mut data_length = None;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let length = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().ok()?) as usize;
        offset += 8;
        if offset + length > bytes.len() {
            break;
        }
        if id == b"fmt " && length >= 16 {
            byte_rate = Some(u32::from_le_bytes(
                bytes[offset + 8..offset + 12].try_into().ok()?,
            ));
        } else if id == b"data" {
            data_length = Some(length);
        }
        offset += length + (length % 2);
    }
    let duration = data_length? as f64 / byte_rate? as f64;
    (duration > 0.0).then_some(duration)
}

fn probe_duration(path: &Path) -> Option<f64> {
    let command = std::env::var_os("TURKIFY_TOOLS_DIR")
        .map(PathBuf::from)
        .map(|tools| tools.join("ffmpeg").join(crate::executable_name("ffmpeg")))
        .filter(|candidate| candidate.is_file())
        .or_else(|| {
            let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("."));
            let bundled = home.join(".spotdl").join(crate::executable_name("ffmpeg"));
            bundled.is_file().then_some(bundled)
        })
        .unwrap_or_else(|| PathBuf::from("ffmpeg"));
    let null_target = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let mut command = std::process::Command::new(command);
    command
        .args(["-hide_banner", "-i"])
        .arg(path)
        .args(["-map", "0:a:0", "-t", "0.1", "-f", "null", null_target])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    if let Ok(mut child) = command.spawn() {
        #[cfg(windows)]
        if crate::job::assign_pid_to_active_job(child.id()).is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        let started = std::time::Instant::now();
        let mut finished = false;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => {
                    finished = true;
                    break;
                }
                Ok(None) if started.elapsed() < std::time::Duration::from_secs(20) => {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
                _ => {
                    let _ = child.kill();
                    break;
                }
            }
        }
        if finished {
            if let Ok(output) = child.wait_with_output() {
                if output.status.success() {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    if let Some(start) = stderr.find("Duration:") {
                        let value = stderr[start + 9..].trim_start();
                        let time = value.split_whitespace().next().unwrap_or_default();
                        let parts = time.split(':').collect::<Vec<_>>();
                        if parts.len() == 3 {
                            let hours = parts[0].parse::<f64>().unwrap_or(0.0);
                            let minutes = parts[1].parse::<f64>().unwrap_or(0.0);
                            let seconds =
                                parts[2].trim_end_matches(',').parse::<f64>().unwrap_or(0.0);
                            let duration = hours * 3600.0 + minutes * 60.0 + seconds;
                            if duration > 0.0 {
                                return Some(duration);
                            }
                        }
                    }
                }
            }
        }
    } else {
        return None;
    }
    Some(wav_duration(path).unwrap_or(0.0))
}

fn read_duration_cache(musics: &Path) -> Value {
    std::fs::read(musics.join(".turkify-durations.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(|value| value.is_object())
        .unwrap_or_else(|| json!({}))
}

pub fn handle_media_list(root: &Path) -> Response<ResponseBody> {
    let musics = crate::media::musics_dir(root);
    let entries = match std::fs::read_dir(&musics) {
        Ok(entries) => entries.filter_map(|entry| entry.ok()).collect::<Vec<_>>(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return json_response(StatusCode::OK, json!([]));
        }
        Err(_) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({"error": "Liste okunamadı."}),
            );
        }
    };
    let meta = ensure_track_library_ids(&musics);
    let migration = migration_legacy_names(&musics);
    prune_orphaned_track_data(&musics);
    let cache_target = musics.join(".turkify-durations.json");
    let result = (|| -> std::io::Result<Value> {
        let _cache_guard = crate::file_lock::acquire_file_lock(
            &cache_target,
            crate::file_lock::LockOwner::Rust,
            std::time::Duration::from_secs(10),
        )?;
        let cached = read_duration_cache(&musics);
        let mut durations = serde_json::Map::new();
        let mut items = Vec::new();
        for entry in entries {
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
                .map(|value| format!(".{}", value.to_string_lossy()).to_lowercase())
                .unwrap_or_default();
            let Some(media_type) = crate::media::content_type(&extension) else {
                continue;
            };
            if media_type.starts_with("image/") {
                continue;
            }
            let path = entry.path();
            let Ok(stat) = std::fs::metadata(&path) else {
                continue;
            };
            if !stat.is_file() {
                continue;
            }
            let modified_at = modified_at(&stat);
            let known = cached.get(&file_name);
            let mut duration = known
                .filter(|known| {
                    known.get("size").and_then(Value::as_f64) == Some(stat.len() as f64)
                        && known
                            .get("modifiedAt")
                            .and_then(Value::as_f64)
                            .is_some_and(|cached| (cached - modified_at).abs() < 1.0)
                        && known
                            .get("duration")
                            .and_then(Value::as_f64)
                            .is_some_and(|value| value.is_finite() && value > 0.0)
                })
                .and_then(|known| known.get("duration"))
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            if duration <= 0.0 {
                duration = match probe_duration(&path) {
                    Some(duration) => duration,
                    None => {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::Unsupported,
                            "ffmpeg unavailable",
                        ));
                    }
                };
            }
            if duration > 0.0 {
                durations.insert(
                    file_name.clone(),
                    json!({"size": stat.len(), "modifiedAt": js_number(modified_at), "duration": js_number(duration)}),
                );
            }
            let entry_meta = meta.get(&file_name);
            let stem = Path::new(&file_name)
                .file_stem()
                .map(|value| value.to_string_lossy().into_owned())
                .unwrap_or_default();
            let mut cover = entry_meta
                .and_then(|value| value.get("coverFile"))
                .and_then(Value::as_str)
                .filter(|candidate| musics.join(candidate).is_file())
                .map(str::to_string);
            if cover.is_none() {
                for image_extension in [".jpg", ".jpeg", ".png", ".webp"] {
                    let candidate = format!("{stem}{image_extension}");
                    if musics.join(&candidate).is_file() {
                        cover = Some(candidate);
                        break;
                    }
                }
            }
            let (fallback_artist, fallback_album, fallback_title) = parse_filename(&file_name);
            let title = entry_meta
                .and_then(|value| value.get("title"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or(&fallback_title);
            let artist = entry_meta
                .and_then(|value| value.get("artist"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or(&fallback_artist);
            let album = entry_meta
                .and_then(|value| value.get("album"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or(&fallback_album);
            let mut item = serde_json::Map::new();
            item.insert("duration".into(), js_number(duration));
            item.insert("fileName".into(), json!(file_name));
            item.insert(
                "title".into(),
                json!(if title.is_empty() { &stem } else { title }),
            );
            item.insert("artist".into(), json!(artist));
            item.insert("album".into(), json!(album));
            if let Some(origin) = entry_meta
                .and_then(|value| value.get("origin"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                item.insert("origin".into(), json!(origin));
            }
            if let Some(cover) = cover {
                item.insert("coverFile".into(), json!(cover));
            }
            for key in ["externalId", "libraryId"] {
                if let Some(value) = entry_meta
                    .and_then(|meta| meta.get(key))
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                {
                    item.insert(key.into(), json!(value));
                }
            }
            if entry_meta
                .and_then(|value| value.get("podcast"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                item.insert("podcast".into(), json!(true));
            }
            if let Some(height) = entry_meta.and_then(|value| value.get("videoHeight")) {
                item.insert("videoHeight".into(), height.clone());
            }
            let video_by_extension = matches!(
                extension.as_str(),
                ".mp4"
                    | ".m4v"
                    | ".mkv"
                    | ".mov"
                    | ".3gp"
                    | ".3g2"
                    | ".ogv"
                    | ".avi"
                    | ".wmv"
                    | ".flv"
                    | ".f4v"
                    | ".ts"
                    | ".mts"
                    | ".m2ts"
                    | ".mpg"
                    | ".mpeg"
                    | ".m2v"
                    | ".vob"
                    | ".divx"
            );
            if video_by_extension
                || entry_meta
                    .and_then(|value| value.get("videoHeight"))
                    .is_some()
                || entry_meta
                    .and_then(|value| value.get("video"))
                    .and_then(Value::as_bool)
                    == Some(true)
            {
                item.insert("video".into(), json!(true));
            }
            if let Some(id) = entry_meta
                .and_then(|value| value.get("libraryId"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                let mut previous = Vec::new();
                if let Some(names) = entry_meta
                    .and_then(|value| value.get("previousFileNames"))
                    .and_then(Value::as_array)
                {
                    for name in names {
                        if !previous.iter().any(|existing| existing == name) {
                            previous.push(name.clone());
                        }
                    }
                }
                if let Some(names) = migration.get(id) {
                    for name in names {
                        if !previous.iter().any(|existing| existing == name) {
                            previous.push(Value::String(name.clone()));
                        }
                    }
                }
                item.insert("previousFileNames".into(), Value::Array(previous));
            }
            if let Some(previous_ids) = entry_meta
                .and_then(|value| value.get("previousLibraryIds"))
                .and_then(Value::as_array)
                .filter(|values| !values.is_empty())
            {
                item.insert(
                    "previousLibraryIds".into(),
                    Value::Array(previous_ids.clone()),
                );
            }
            item.insert("size".into(), json!(stat.len()));
            item.insert("modifiedAt".into(), js_number(modified_at));
            items.push((modified_at, Value::Object(item)));
        }
        items.sort_by(|left, right| {
            right
                .0
                .partial_cmp(&left.0)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        if Value::Object(durations.clone()) != cached {
            let temporary = cache_target.with_file_name(format!(
                ".turkify-durations.json.{}.tmp",
                uuid::Uuid::new_v4()
            ));
            std::fs::write(&temporary, serde_json::to_vec(&durations)?)?;
            std::fs::rename(&temporary, &cache_target)?;
        }
        Ok(Value::Array(
            items.into_iter().map(|(_, item)| item).collect(),
        ))
    })();
    match result {
        Ok(items) => json_response(StatusCode::OK, items),
        Err(error) if error.kind() == std::io::ErrorKind::Unsupported => json_response(
            StatusCode::NOT_IMPLEMENTED,
            json!({"error": "ffmpeg unavailable"}),
        ),
        Err(_) => json_response(StatusCode::OK, json!([])),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("media-list-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("Musics")).unwrap();
        root
    }

    async fn body(response: Response<ResponseBody>) -> Value {
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn empty_folder_returns_an_empty_list() {
        let root = root("empty");
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        assert_eq!(body(handle_media_list(&root)).await, json!([]));
        std::env::remove_var("TURKIFY_DATA_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn provenance_gets_a_persistent_uuid_and_orphans_are_pruned() {
        let root = root("uuid");
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        let musics = root.join("Musics");
        std::fs::write(musics.join("song.mp3"), b"song").unwrap();
        std::fs::write(musics.join("song.jpg"), b"cover").unwrap();
        std::fs::write(
            musics.join(".turkify-meta.json"),
            r#"{
              "song.mp3":{"title":"Song","artist":"","album":"","origin":"youtube","externalId":"yt-1","coverFile":"song.jpg","updatedAt":1},
              "orphan.mp3":{"title":"dead","artist":"","album":"","updatedAt":1}
            }"#,
        )
        .unwrap();
        let stat = std::fs::metadata(musics.join("song.mp3")).unwrap();
        let modified = stat
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64()
            * 1000.0;
        std::fs::write(
            musics.join(".turkify-durations.json"),
            format!(r#"{{"song.mp3":{{"size":4,"modifiedAt":{modified},"duration":123.5}}}}"#),
        )
        .unwrap();
        let response = handle_media_list(&root);
        assert_eq!(response.status(), StatusCode::OK);
        let items = body(response).await;
        let id = items[0]["libraryId"].as_str().unwrap();
        assert_eq!(id.len(), 36);
        assert!(items[0]["previousFileNames"].is_array());
        let meta = std::fs::read_to_string(musics.join(".turkify-meta.json")).unwrap();
        assert!(meta.contains(id));
        assert!(!meta.contains("orphan.mp3"));
        std::env::remove_var("TURKIFY_DATA_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn fractional_legacy_modified_at_reuses_cache_without_rewriting() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = root("fractional-cache");
        struct Cleanup {
            root: PathBuf,
            data_dir: Option<std::ffi::OsString>,
            tools_dir: Option<std::ffi::OsString>,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                for (key, value) in [
                    ("TURKIFY_DATA_DIR", self.data_dir.take()),
                    ("TURKIFY_TOOLS_DIR", self.tools_dir.take()),
                ] {
                    if let Some(value) = value {
                        std::env::set_var(key, value);
                    } else {
                        std::env::remove_var(key);
                    }
                }
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }
        let _cleanup = Cleanup {
            data_dir: std::env::var_os("TURKIFY_DATA_DIR"),
            tools_dir: std::env::var_os("TURKIFY_TOOLS_DIR"),
            root: root.clone(),
        };
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        std::env::set_var("TURKIFY_TOOLS_DIR", root.join("tools"));
        let musics = root.join("Musics");
        let media = musics.join("song.mp3");
        std::fs::write(&media, b"song").unwrap();
        let invalid_ffmpeg = root
            .join("tools")
            .join("ffmpeg")
            .join(crate::executable_name("ffmpeg"));
        std::fs::create_dir_all(invalid_ffmpeg.parent().unwrap()).unwrap();
        std::fs::write(invalid_ffmpeg, b"not an executable").unwrap();
        let stat = std::fs::metadata(&media).unwrap();
        let legacy_modified_at = modified_at(&stat).floor() + 0.25;
        let cache = musics.join(".turkify-durations.json");
        std::fs::write(
            &cache,
            format!(
                r#"{{"song.mp3":{{"size":{},"modifiedAt":{},"duration":123.5}}}}"#,
                stat.len(),
                legacy_modified_at
            ),
        )
        .unwrap();

        let first = handle_media_list(&root);
        assert_eq!(first.status(), StatusCode::OK);
        let first_items = body(first).await;
        assert_eq!(first_items[0]["duration"], json!(123.5));
        let cache_bytes = std::fs::read(&cache).unwrap();
        let cache_modified = std::fs::metadata(&cache).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));

        let second = handle_media_list(&root);
        assert_eq!(second.status(), StatusCode::OK);
        let second_items = body(second).await;
        assert_eq!(second_items[0]["duration"], json!(123.5));
        assert_eq!(std::fs::read(&cache).unwrap(), cache_bytes);
        assert_eq!(
            std::fs::metadata(&cache).unwrap().modified().unwrap(),
            cache_modified
        );
    }

    #[tokio::test]
    async fn modified_at_cache_rejects_one_ms_and_size_changes() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = root("negative-cache");
        struct Cleanup {
            root: PathBuf,
            data_dir: Option<std::ffi::OsString>,
            tools_dir: Option<std::ffi::OsString>,
        }
        impl Drop for Cleanup {
            fn drop(&mut self) {
                for (key, value) in [
                    ("TURKIFY_DATA_DIR", self.data_dir.take()),
                    ("TURKIFY_TOOLS_DIR", self.tools_dir.take()),
                ] {
                    if let Some(value) = value {
                        std::env::set_var(key, value);
                    } else {
                        std::env::remove_var(key);
                    }
                }
                let _ = std::fs::remove_dir_all(&self.root);
            }
        }
        let _cleanup = Cleanup {
            data_dir: std::env::var_os("TURKIFY_DATA_DIR"),
            tools_dir: std::env::var_os("TURKIFY_TOOLS_DIR"),
            root: root.clone(),
        };
        std::env::set_var("TURKIFY_DATA_DIR", &root);
        std::env::set_var("TURKIFY_TOOLS_DIR", root.join("tools"));
        let musics = root.join("Musics");
        let media = musics.join("song.mp3");
        std::fs::write(&media, b"song").unwrap();
        let invalid_ffmpeg = root
            .join("tools")
            .join("ffmpeg")
            .join(crate::executable_name("ffmpeg"));
        std::fs::create_dir_all(invalid_ffmpeg.parent().unwrap()).unwrap();
        std::fs::write(invalid_ffmpeg, b"not an executable").unwrap();
        let stat = std::fs::metadata(&media).unwrap();
        let modified_at = modified_at(&stat);
        let cache = musics.join(".turkify-durations.json");

        for (size, cached_modified_at) in [
            (stat.len(), modified_at + 1.0),
            (stat.len() + 1, modified_at),
        ] {
            std::fs::write(
                &cache,
                format!(
                    r#"{{"song.mp3":{{"size":{},"modifiedAt":{},"duration":123.5}}}}"#,
                    size, cached_modified_at
                ),
            )
            .unwrap();
            let response = handle_media_list(&root);
            assert_eq!(response.status(), StatusCode::NOT_IMPLEMENTED);
        }
    }

    #[cfg(unix)]
    #[test]
    fn probes_wav_duration_with_the_same_ffmpeg_path() {
        use std::os::unix::fs::PermissionsExt;

        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = root("wav-probe");
        let ffmpeg = root.join("tools").join("ffmpeg").join("ffmpeg");
        std::fs::create_dir_all(ffmpeg.parent().unwrap()).unwrap();
        std::fs::write(
            &ffmpeg,
            "#!/bin/sh\nprintf 'Duration: 00:00:01.00, start: 0.000000, bitrate: 128 kb/s\\n' >&2\n",
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&ffmpeg).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&ffmpeg, permissions).unwrap();
        let wav = root.join("unknown.wav");
        std::fs::copy(Path::new("../.release-test/unknown.wav"), &wav).unwrap();
        std::env::set_var("TURKIFY_TOOLS_DIR", root.join("tools"));
        let duration = probe_duration(&wav);
        assert_eq!(duration, Some(1.0));
        std::env::remove_var("TURKIFY_TOOLS_DIR");
        std::fs::remove_dir_all(root).unwrap();
    }
}
