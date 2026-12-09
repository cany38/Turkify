use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::Value;

use crate::transfer_merge::update_meta_entry;
use crate::transfer_peer::RemoteTrack;

fn former_ids(entry: &mut serde_json::Map<String, Value>) {
    let Some(current) = entry
        .get("libraryId")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return;
    };
    let mut previous = entry
        .get("previousLibraryIds")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !previous
        .iter()
        .any(|id| id.as_str() == Some(current.as_str()))
    {
        previous.push(Value::String(current));
    }
    let start = previous.len().saturating_sub(50);
    entry.insert(
        "previousLibraryIds".into(),
        Value::Array(previous.split_off(start)),
    );
}

pub fn align_track_ids(remote: &[RemoteTrack], musics: &Path) -> HashMap<String, String> {
    let meta = crate::track_meta::read_track_meta(musics);
    let mut mapping = HashMap::new();
    let mut local_by_external = HashMap::new();
    for (file_name, record) in &meta {
        if let Some(external) = record.get("externalId").and_then(Value::as_str) {
            local_by_external
                .entry(external.to_string())
                .or_insert_with(|| file_name.clone());
        }
    }
    let mut claimed = HashSet::new();
    for track in remote {
        let Some(next_id) = &track.library_id else {
            continue;
        };
        if let Some(record) = meta.get(&track.file_name) {
            if record.get("libraryId").and_then(Value::as_str) == Some(next_id.as_str()) {
                claimed.insert(track.file_name.clone());
                continue;
            }
            let previous = record
                .get("libraryId")
                .and_then(Value::as_str)
                .map(|id| format!("download-{id}"))
                .unwrap_or_else(|| format!("disk-{}", track.file_name));
            let next = format!("download-{next_id}");
            if previous == next {
                claimed.insert(track.file_name.clone());
                continue;
            }
            let updated = update_meta_entry(musics, &track.file_name, |entry| {
                former_ids(entry);
                entry.insert("libraryId".into(), Value::String(next_id.clone()));
                entry.insert(
                    "updatedAt".into(),
                    serde_json::json!(crate::remote_error::now_ms()),
                );
                true
            });
            if updated {
                mapping.insert(previous, next);
                claimed.insert(track.file_name.clone());
            }
            continue;
        }
        let Some(external) = &track.external_id else {
            continue;
        };
        let Some(local_file) = local_by_external.get(external) else {
            continue;
        };
        if claimed.contains(local_file) {
            continue;
        }
        let Some(record) = meta.get(local_file) else {
            continue;
        };
        if record.get("libraryId").and_then(Value::as_str) == Some(next_id.as_str()) {
            claimed.insert(local_file.clone());
            continue;
        }
        let previous = record
            .get("libraryId")
            .and_then(Value::as_str)
            .map(|id| format!("download-{id}"))
            .unwrap_or_else(|| format!("disk-{local_file}"));
        let next = format!("download-{next_id}");
        if previous == next {
            claimed.insert(local_file.clone());
            continue;
        }
        let updated = update_meta_entry(musics, local_file, |entry| {
            former_ids(entry);
            entry.insert("libraryId".into(), Value::String(next_id.clone()));
            entry.insert(
                "updatedAt".into(),
                serde_json::json!(crate::remote_error::now_ms()),
            );
            true
        });
        if updated {
            mapping.insert(previous, next);
            claimed.insert(local_file.clone());
        }
    }
    mapping
}

pub fn write_shared_settings(bundle: &Value, musics: &Path) -> bool {
    let target = musics.join(".turkify-shared-settings.json");
    let _guard = crate::file_lock::acquire_file_lock(
        &target,
        crate::file_lock::LockOwner::Rust,
        std::time::Duration::from_secs(10),
    );
    let temporary = musics.join(format!(
        ".turkify-shared-settings.json.tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let result = (|| {
        std::fs::create_dir_all(musics)?;
        std::fs::write(&temporary, serde_json::to_vec(bundle)?)?;
        std::fs::rename(&temporary, &target)
    })();
    let _ = std::fs::remove_file(&temporary);
    result.is_ok()
}
