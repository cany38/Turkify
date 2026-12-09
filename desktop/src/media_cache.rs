use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::Value;

use crate::playback_api::parse_stream_url_expiry;
use crate::remote_error::now_ms;

const MAX_AGE_MS: u64 = 30 * 60 * 1000;
const EXPIRY_MARGIN_MS: u64 = 30_000;
const MAX_ENTRIES: usize = 64;
const MAX_ALIASES: usize = 512;

#[derive(Clone, Debug)]
pub struct MediaEntry {
    pub info: Value,
    pub probe_lines: HashMap<String, Option<String>>,
    pub streams: HashMap<String, Value>,
    pub expires_at: u64,
}

#[derive(Default)]
struct Store {
    entries: HashMap<String, MediaEntry>,
    aliases: HashMap<String, String>,
}

#[derive(Default)]
pub struct MediaExtractCache {
    store: Mutex<Store>,
}

pub fn youtube_key(video_id: &str) -> String {
    format!("yt:{video_id}")
}

pub fn instagram_key(shortcode: &str) -> String {
    format!("ig:{shortcode}")
}

pub fn search_key(query: &str) -> String {
    format!("q:{}", query.trim().to_lowercase())
}

impl MediaExtractCache {
    pub fn get(&self, key: &str) -> Option<MediaEntry> {
        self.get_at(key, now_ms())
    }

    fn get_at(&self, key: &str, now: u64) -> Option<MediaEntry> {
        let mut store = self.store.lock().unwrap();
        let canonical = store
            .aliases
            .get(key)
            .cloned()
            .unwrap_or_else(|| key.to_string());
        let fresh = store
            .entries
            .get(&canonical)
            .filter(|entry| entry.expires_at > now)
            .cloned();
        if fresh.is_none() {
            store.entries.remove(&canonical);
            store.aliases.remove(key);
        }
        fresh
    }

    pub fn put(
        &self,
        key: &str,
        info: Value,
        probe_lines: HashMap<String, Option<String>>,
        streams: HashMap<String, Value>,
    ) -> MediaEntry {
        self.put_at(key, info, probe_lines, streams, now_ms())
    }

    fn put_at(
        &self,
        key: &str,
        info: Value,
        probe_lines: HashMap<String, Option<String>>,
        streams: HashMap<String, Value>,
        now: u64,
    ) -> MediaEntry {
        let expires_at = expiry_for(&info, now);
        let entry = MediaEntry {
            info,
            probe_lines,
            streams,
            expires_at,
        };
        let mut store = self.store.lock().unwrap();
        if !store.entries.contains_key(key) && store.entries.len() >= MAX_ENTRIES {
            let oldest = store
                .entries
                .iter()
                .min_by_key(|(_, stored)| stored.expires_at)
                .map(|(name, _)| name.clone());
            if let Some(oldest) = oldest {
                store.entries.remove(&oldest);
            }
        }
        store.entries.insert(key.to_string(), entry.clone());
        entry
    }

    pub fn add_stream(&self, key: &str, selector: &str, stream: Value) {
        let mut store = self.store.lock().unwrap();
        let canonical = store
            .aliases
            .get(key)
            .cloned()
            .unwrap_or_else(|| key.to_string());
        if let Some(entry) = store.entries.get_mut(&canonical) {
            entry.streams.insert(selector.to_string(), stream);
        }
    }

    pub fn alias(&self, alias: &str, canonical: &str) {
        let mut store = self.store.lock().unwrap();
        if store.aliases.len() >= MAX_ALIASES {
            store.aliases.clear();
        }
        store
            .aliases
            .insert(alias.to_string(), canonical.to_string());
    }

    pub fn invalidate(&self, key: &str) {
        let mut store = self.store.lock().unwrap();
        let canonical = store
            .aliases
            .remove(key)
            .unwrap_or_else(|| key.to_string());
        store.entries.remove(&canonical);
    }
}

pub fn expiry_for(info: &Value, now: u64) -> u64 {
    let mut expires_at = now + MAX_AGE_MS;
    for format in info.get("formats").and_then(Value::as_array).into_iter().flatten() {
        let Some(url) = format.get("url").and_then(Value::as_str) else {
            continue;
        };
        if let Some(expiry) = parse_stream_url_expiry(url) {
            expires_at = expires_at.min(expiry.saturating_sub(EXPIRY_MARGIN_MS));
        }
    }
    expires_at
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn store(cache: &MediaExtractCache, key: &str, now: u64) -> MediaEntry {
        cache.put_at(key, json!({"formats": []}), HashMap::new(), HashMap::new(), now)
    }

    #[test]
    fn an_entry_is_served_until_its_expiry_and_then_dropped() {
        let cache = MediaExtractCache::default();
        let stored = store(&cache, "yt:abc", 1_000_000);
        assert_eq!(stored.expires_at, 1_000_000 + MAX_AGE_MS);
        assert!(cache.get_at("yt:abc", 1_000_000 + MAX_AGE_MS - 1).is_some());
        assert!(cache.get_at("yt:abc", 1_000_000 + MAX_AGE_MS).is_none());
        assert!(cache.store.lock().unwrap().entries.is_empty());
    }

    #[test]
    fn invalidate_removes_only_the_named_entry() {
        let cache = MediaExtractCache::default();
        store(&cache, "yt:one", 1_000);
        store(&cache, "ig:two", 1_000);
        cache.invalidate("yt:one");
        assert!(cache.get_at("yt:one", 1_001).is_none());
        assert!(cache.get_at("ig:two", 1_001).is_some());
    }

    #[test]
    fn the_entry_closest_to_expiry_is_evicted_when_full() {
        let cache = MediaExtractCache::default();
        for index in 0..MAX_ENTRIES as u64 {
            store(&cache, &format!("yt:{index}"), 1_000 + index);
        }
        store(&cache, "yt:new", 5_000);
        assert_eq!(cache.store.lock().unwrap().entries.len(), MAX_ENTRIES);
        assert!(cache.get_at("yt:0", 5_000).is_none());
        assert!(cache.get_at("yt:new", 5_000).is_some());
    }

    #[test]
    fn a_stream_added_through_an_alias_lands_on_the_canonical_entry() {
        let cache = MediaExtractCache::default();
        store(&cache, "yt:abc", 1_000);
        cache.alias("q:some song", "yt:abc");
        cache.add_stream("q:some song", "bestaudio", json!({"url": "https://example.test/a"}));
        let entry = cache.get_at("q:some song", 1_001).expect("alias resolves");
        assert!(entry.streams.contains_key("bestaudio"));
    }
}
