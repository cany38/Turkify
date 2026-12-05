use std::collections::HashSet;
use std::path::Path;

use serde_json::{Map, Value};

use crate::transfer_peer::RemoteTrack;

pub fn pending_tracks(
    remote: &[RemoteTrack],
    local: &HashSet<String>,
    local_external: &HashSet<String>,
) -> Vec<RemoteTrack> {
    let mut seen = HashSet::new();
    let mut seen_external = HashSet::new();
    let mut output = Vec::new();
    for track in remote {
        let key = track.file_name.to_lowercase();
        if track
            .external_id
            .as_ref()
            .is_some_and(|id| local_external.contains(id) || seen_external.contains(id))
        {
            continue;
        }
        if let Some(id) = &track.external_id {
            seen_external.insert(id.clone());
        }
        if local.contains(&key) || seen.contains(&key) {
            continue;
        }
        seen.insert(key);
        output.push(track.clone());
    }
    output
}

fn append_ids(
    out: &mut Vec<String>,
    seen: &mut HashSet<String>,
    source: Option<&Vec<Value>>,
    mapping: Option<&std::collections::HashMap<String, String>>,
    cap: usize,
) {
    let Some(source) = source else { return };
    for raw in source {
        if out.len() >= cap {
            return;
        }
        let Some(raw) = raw.as_str() else { continue };
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 200 {
            continue;
        }
        let id = mapping
            .and_then(|mapping| mapping.get(trimmed))
            .cloned()
            .unwrap_or_else(|| trimmed.to_string());
        if seen.insert(id.clone()) {
            out.push(id);
        }
    }
}

fn merge_ids(
    local: Option<&Vec<Value>>,
    remote: Option<&Vec<Value>>,
    mapping: Option<&std::collections::HashMap<String, String>>,
    cap: usize,
) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    append_ids(&mut out, &mut seen, local, mapping, cap * 2);
    append_ids(&mut out, &mut seen, remote, None, cap * 2);
    if out.len() > cap {
        out = out.split_off(out.len() - cap);
    }
    out.into_iter().map(Value::String).collect()
}

fn shaped_playlist(value: &Value) -> bool {
    value
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.trim().is_empty())
        && value.get("name").and_then(Value::as_str).is_some()
        && value.get("trackIds").and_then(Value::as_array).is_some()
}

fn merge_playlists(
    local: Option<&Vec<Value>>,
    remote: Option<&Vec<Value>>,
    mapping: Option<&std::collections::HashMap<String, String>>,
) -> Vec<Value> {
    let mut merged = Vec::new();
    for candidate in local
        .into_iter()
        .flatten()
        .filter(|value| shaped_playlist(value))
        .take(200)
    {
        let mut copy = candidate.clone();
        let mut ids = Vec::new();
        append_ids(
            &mut ids,
            &mut HashSet::new(),
            candidate.get("trackIds").and_then(Value::as_array),
            mapping,
            2000,
        );
        copy.as_object_mut().unwrap().insert(
            "trackIds".into(),
            Value::Array(ids.into_iter().map(Value::String).collect()),
        );
        merged.push(copy);
    }
    for candidate in remote
        .into_iter()
        .flatten()
        .filter(|value| shaped_playlist(value))
        .take(200_usize.saturating_sub(merged.len()))
    {
        let existing = merged.iter_mut().find(|entry| {
            entry.get("id") == candidate.get("id") || entry.get("name") == candidate.get("name")
        });
        let Some(target) = existing else {
            merged.push(candidate.clone());
            continue;
        };
        let ids = target
            .get("trackIds")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut ids = ids
            .into_iter()
            .filter_map(|value| value.as_str().map(str::to_string))
            .collect::<Vec<_>>();
        let mut seen = ids.iter().cloned().collect::<HashSet<_>>();
        append_ids(
            &mut ids,
            &mut seen,
            candidate.get("trackIds").and_then(Value::as_array),
            None,
            2000,
        );
        target.as_object_mut().unwrap().insert(
            "trackIds".into(),
            Value::Array(ids.into_iter().map(Value::String).collect()),
        );
        if let Some(remote_imported) = candidate.get("importedTracks").and_then(Value::as_array) {
            let mut local_imported = target
                .get("importedTracks")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let mut seen = local_imported
                .iter()
                .filter_map(|item| item.get("id").and_then(Value::as_str).map(str::to_string))
                .collect::<HashSet<_>>();
            for item in remote_imported {
                if item
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| seen.insert(id.to_string()))
                {
                    local_imported.push(item.clone());
                }
            }
            target
                .as_object_mut()
                .unwrap()
                .insert("importedTracks".into(), Value::Array(local_imported));
        }
    }
    merged
}

fn merge_external(local: Option<&Vec<Value>>, remote: Option<&Vec<Value>>) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in local
        .into_iter()
        .flatten()
        .chain(remote.into_iter().flatten())
    {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        if seen.insert(id.to_string()) {
            out.push(item.clone());
        }
    }
    out
}

pub fn merge_library(
    local: &Value,
    remote: &Value,
    mapping: &std::collections::HashMap<String, String>,
    source_ids: &HashSet<String>,
) -> Value {
    let local_removals = local
        .get("removedTrackIds")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|value| {
            let Some(id) = value.as_str() else {
                return false;
            };
            !id.strip_prefix("download-")
                .is_some_and(|id| source_ids.contains(id))
        })
        .collect::<Vec<_>>();
    let mut result = Map::new();
    result.insert(
        "likedIds".into(),
        Value::Array(merge_ids(
            local.get("likedIds").and_then(Value::as_array),
            remote.get("likedIds").and_then(Value::as_array),
            Some(mapping),
            5000,
        )),
    );
    result.insert(
        "playlists".into(),
        Value::Array(merge_playlists(
            local.get("playlists").and_then(Value::as_array),
            remote.get("playlists").and_then(Value::as_array),
            Some(mapping),
        )),
    );
    result.insert(
        "removedTrackIds".into(),
        Value::Array(merge_ids(
            Some(&local_removals),
            remote.get("removedTrackIds").and_then(Value::as_array),
            Some(mapping),
            5000,
        )),
    );
    result.insert(
        "externalTracks".into(),
        Value::Array(merge_external(
            local.get("externalTracks").and_then(Value::as_array),
            remote.get("externalTracks").and_then(Value::as_array),
        )),
    );
    Value::Object(result)
}

pub fn source_library_ids(remote: &[RemoteTrack]) -> HashSet<String> {
    remote
        .iter()
        .filter_map(|track| track.library_id.clone())
        .collect()
}

pub fn update_meta_entry(
    musics: &Path,
    file_name: &str,
    update: impl FnOnce(&mut Map<String, Value>) -> bool,
) -> bool {
    let _guard = crate::file_lock::acquire_file_lock(
        &musics.join(".turkify-meta.json"),
        crate::file_lock::LockOwner::Rust,
        std::time::Duration::from_secs(10),
    );
    let Some(mut record) = crate::track_meta::read_track_meta_raw(musics) else {
        return false;
    };
    let Some(mut entry) = record.get(file_name).and_then(Value::as_object).cloned() else {
        return false;
    };
    if !crate::media::is_meta_entry(&Value::Object(entry.clone())) || !update(&mut entry) {
        return false;
    }
    if !crate::media::is_meta_entry(&Value::Object(entry.clone())) {
        return false;
    }
    record.insert(file_name.into(), Value::Object(entry));
    crate::track_meta::write_track_meta(musics, &record).is_ok()
}
