use std::fs;
use std::io;
use std::path::Path;
use std::time::Duration;

use serde_json::{Map, Value};

use crate::file_lock::{acquire_file_lock, LockOwner};
use crate::media::is_meta_entry;

pub type TrackMetaMap = Map<String, Value>;

fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && !key.starts_with('.')
        && Path::new(key).file_name().and_then(|name| name.to_str()) == Some(key)
        && !key
            .chars()
            .any(|character| character <= '\u{1f}' || character == '\u{7f}')
}

pub fn read_track_meta_raw(musics: &Path) -> Option<TrackMetaMap> {
    let path = musics.join(".turkify-meta.json");
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Some(TrackMetaMap::new()),
        Err(_) => return None,
    };
    let text = String::from_utf8_lossy(&bytes);
    if text.trim_start_matches('\u{feff}').trim().is_empty() {
        return Some(TrackMetaMap::new());
    }
    let parsed: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let record = parsed.as_object()?;
    let mut output = TrackMetaMap::new();
    for (key, value) in record {
        if valid_key(key) {
            output.insert(key.clone(), value.clone());
        }
    }
    Some(output)
}

pub fn read_track_meta(musics: &Path) -> TrackMetaMap {
    read_track_meta_raw(musics)
        .unwrap_or_default()
        .into_iter()
        .filter(|(_, value)| is_meta_entry(value))
        .collect()
}

pub fn write_track_meta(musics: &Path, record: &TrackMetaMap) -> io::Result<()> {
    fs::create_dir_all(musics)?;
    let target = musics.join(".turkify-meta.json");
    let temporary = target.with_file_name(format!(
        ".turkify-meta.json.tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let data = serde_json::to_vec(record)?;
    let result = (|| {
        fs::write(&temporary, data)?;
        fs::rename(&temporary, &target)
    })();
    let _ = fs::remove_file(&temporary);
    result
}

pub fn remove_track_meta_entry(musics: &Path, file_name: &str) {
    let result = (|| -> io::Result<()> {
        let _guard = acquire_file_lock(
            &musics.join(".turkify-meta.json"),
            LockOwner::Rust,
            Duration::from_secs(10),
        )?;
        let Some(mut record) = read_track_meta_raw(musics) else {
            return Ok(());
        };
        if record.remove(file_name).is_some() {
            write_track_meta(musics, &record)?;
        }
        Ok(())
    })();
    let _ = result;
}
