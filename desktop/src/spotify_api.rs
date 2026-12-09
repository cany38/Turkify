use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use http_body_util::BodyExt;
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use regex::Regex;
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

use crate::media::ResponseBody;
use crate::remote_error::{now_ms, slice_text, RemoteError, RemoteResult};
use crate::settings_api::json_response;

const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
const FALLBACK_COVER: &str = "/covers/demo-01.svg";
const LARGE_COVER_MARK: &str = "ab67616d0000b273";
const MAX_SIMILAR_TRACKS: usize = 30;

pub struct SpotifyState {
    token: Mutex<Option<(String, u64)>>,
    hashes: Mutex<HashMap<String, String>>,
    hash_lookup: tokio::sync::Mutex<()>,
    similar_cache: Mutex<VecDeque<(String, Vec<Value>, u64)>>,
}

impl SpotifyState {
    pub fn new() -> Self {
        Self {
            token: Mutex::new(None),
            hashes: Mutex::new(HashMap::new()),
            hash_lookup: tokio::sync::Mutex::new(()),
            similar_cache: Mutex::new(VecDeque::new()),
        }
    }
}

fn spotify_home() -> String {
    env::var("TURKIFY_SPOTIFY_HOME_URL").unwrap_or_else(|_| "https://open.spotify.com/".to_string())
}
fn spotify_embed() -> String {
    env::var("TURKIFY_SPOTIFY_EMBED_URL").unwrap_or_else(|_| {
        "https://open.spotify.com/embed/track/4u7EnebtmKWzUH433cf5Qv".to_string()
    })
}
fn spotify_cdn() -> String {
    env::var("TURKIFY_SPOTIFY_CDN_BASE_URL")
        .unwrap_or_else(|_| "https://open.spotifycdn.com/cdn/build/web-player/".to_string())
}
fn pathfinder_url() -> String {
    env::var("TURKIFY_SPOTIFY_PATHFINDER_URL")
        .unwrap_or_else(|_| "https://api-partner.spotify.com/pathfinder/v2/query".to_string())
}

async fn fetch_text(
    url: &str,
    init: Option<(reqwest::Method, Value, HashMap<String, String>)>,
) -> RemoteResult<(u16, String)> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(USER_AGENT)
        .build()
        .map_err(|error| {
            RemoteError::new(format!(
                "Spotify'a ulaşılamadı ({}).",
                slice_text(&error.to_string(), 120)
            ))
        })?;
    let (method, body, headers) =
        init.unwrap_or((reqwest::Method::GET, Value::Null, HashMap::new()));
    let mut request = client.request(method, url);
    for (name, value) in headers {
        request = request.header(name, value);
    }
    if !body.is_null() {
        request = request.json(&body);
    }
    let response = request.send().await.map_err(|error| {
        let reason = if error.is_timeout() {
            "zaman aşımı".to_string()
        } else {
            error.to_string()
        };
        RemoteError::new(format!(
            "Spotify'a ulaşılamadı ({}).",
            slice_text(&reason, 120)
        ))
    })?;
    let status = response.status().as_u16();
    let text = response.text().await.map_err(|error| {
        RemoteError::new(format!(
            "Spotify'a ulaşılamadı ({}).",
            slice_text(&error.to_string(), 120)
        ))
    })?;
    Ok((status, text))
}

fn parse_embed_session(html: &str) -> Option<(String, Option<u64>)> {
    let regex =
        Regex::new(r#"<script id="__NEXT_DATA__" type="application/json">([\s\S]+?)</script>"#)
            .ok()?;
    let captures = regex.captures(html)?;
    let data: Value = serde_json::from_str(captures.get(1)?.as_str()).ok()?;
    let session = data
        .get("props")?
        .get("pageProps")?
        .get("state")?
        .get("settings")?
        .get("session")?;
    let token = session
        .get("accessToken")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())?
        .to_string();
    let expires = session
        .get("accessTokenExpirationTimestampMs")
        .and_then(Value::as_u64);
    Some((token, expires))
}

async fn anonymous_token(state: &SpotifyState, fresh: bool) -> RemoteResult<String> {
    if fresh {
        *state.token.lock().unwrap() = None;
    }
    if !fresh {
        if let Some((token, expires)) = state.token.lock().unwrap().clone() {
            if now_ms() + 30_000 < expires {
                return Ok(token);
            }
        }
    }
    let (status, text) = fetch_text(&spotify_embed(), None).await?;
    if status != 200 {
        *state.token.lock().unwrap() = None;
        return Err(RemoteError::new(format!(
            "Spotify oturumu açılamadı (embed {status})."
        )));
    }
    let Some((token, expires)) = parse_embed_session(&text) else {
        *state.token.lock().unwrap() = None;
        return Err(RemoteError::new(
            "Spotify embed sayfasında oturum anahtarı yok.",
        ));
    };
    *state.token.lock().unwrap() =
        Some((token.clone(), expires.unwrap_or_else(|| now_ms() + 300_000)));
    Ok(token)
}

fn collect_operations(script: &str, hashes: &mut HashMap<String, String>) {
    let Ok(regex) = Regex::new(r#""(\w+)","(?:query|mutation)","([0-9a-f]{64})""#) else {
        return;
    };
    for captures in regex.captures_iter(script) {
        if let (Some(name), Some(hash)) = (captures.get(1), captures.get(2)) {
            hashes.insert(name.as_str().to_string(), hash.as_str().to_string());
        }
    }
}

fn parse_chunk_map(literal: &str) -> HashMap<String, String> {
    let Ok(regex) = Regex::new(r#"(\d+):"([^"]+)""#) else {
        return HashMap::new();
    };
    regex
        .captures_iter(literal)
        .filter_map(|captures| {
            Some((
                captures.get(1)?.as_str().to_string(),
                captures.get(2)?.as_str().to_string(),
            ))
        })
        .collect()
}

fn find_chunk_url(main: &str, chunk: &str) -> Option<String> {
    let map_regex = Regex::new(r#"\{\d+:"[^"]+"(?:,\d+:"[^"]+")*\}"#).ok()?;
    let maps = map_regex
        .find_iter(main)
        .map(|match_| parse_chunk_map(match_.as_str()))
        .collect::<Vec<_>>();
    let hash_regex = Regex::new(r"^[0-9a-f]{6,16}$").ok()?;
    for names in &maps {
        let Some(id) = names
            .iter()
            .find(|(_, name)| name.as_str() == chunk)
            .map(|(id, _)| id)
        else {
            continue;
        };
        if let Some(hashes) = maps.iter().find(|map| {
            !std::ptr::eq(*map, names) && map.get(id).is_some_and(|hash| hash_regex.is_match(hash))
        }) {
            return Some(format!("{}{chunk}.{}.js", spotify_cdn(), hashes.get(id)?));
        }
    }
    None
}

async fn lookup_hashes(state: &SpotifyState) -> RemoteResult<()> {
    let (home_status, home) = fetch_text(&spotify_home(), None).await?;
    if home_status != 200 {
        return Err(RemoteError::new(format!(
            "Spotify ana sayfası açılamadı ({home_status})."
        )));
    }
    let main_regex =
        Regex::new(r"https://open\.spotifycdn\.com/cdn/build/web-player/web-player\.[0-9a-f]+\.js")
            .unwrap();
    let Some(main_url) = main_regex
        .find(&home)
        .map(|match_| match_.as_str().to_string())
    else {
        return Err(RemoteError::new("Spotify web oynatıcı dosyası bulunamadı."));
    };
    let (main_status, main) = fetch_text(&main_url, None).await?;
    if main_status != 200 {
        return Err(RemoteError::new(format!(
            "Spotify web oynatıcı dosyası açılamadı ({main_status})."
        )));
    }
    let mut hashes = state.hashes.lock().unwrap().clone();
    collect_operations(&main, &mut hashes);
    for chunk in ["xpui-routes-search"] {
        if let Some(url) = find_chunk_url(&main, chunk) {
            if let Ok((status, part)) = fetch_text(&url, None).await {
                if status == 200 {
                    collect_operations(&part, &mut hashes);
                }
            }
        }
    }
    *state.hashes.lock().unwrap() = hashes;
    Ok(())
}

async fn operation_hash(
    state: &SpotifyState,
    operation: &str,
    fresh: bool,
) -> RemoteResult<String> {
    if fresh {
        state.hashes.lock().unwrap().clear();
    }
    if !state.hashes.lock().unwrap().contains_key(operation) {
        let _guard = state.hash_lookup.lock().await;
        if !state.hashes.lock().unwrap().contains_key(operation) {
            lookup_hashes(state).await?;
        }
    }
    state
        .hashes
        .lock()
        .unwrap()
        .get(operation)
        .cloned()
        .ok_or_else(|| {
            RemoteError::new(format!(
                "Spotify web oynatıcısında {operation} sorgusu bulunamadı."
            ))
        })
}

async fn pathfinder(
    state: &SpotifyState,
    operation: &str,
    variables: Value,
) -> RemoteResult<Value> {
    let mut token = anonymous_token(state, false).await?;
    let mut hash = operation_hash(state, operation, false).await?;
    let mut renewed_token = false;
    let mut renewed_hash = false;
    loop {
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), format!("Bearer {token}"));
        headers.insert("App-Platform".to_string(), "WebPlayer".to_string());
        let body = json!({
            "operationName":operation,"variables":variables,
            "extensions":{"persistedQuery":{"version":1,"sha256Hash":hash}}
        });
        let (status, text) = fetch_text(
            &pathfinder_url(),
            Some((reqwest::Method::POST, body, headers)),
        )
        .await?;
        if status == 401 {
            *state.token.lock().unwrap() = None;
            if !renewed_token {
                renewed_token = true;
                token = anonymous_token(state, true).await?;
                continue;
            }
        }
        if status == 412 && !renewed_hash {
            renewed_hash = true;
            hash = operation_hash(state, operation, true).await?;
            continue;
        }
        if status != 200 {
            return Err(RemoteError::new(
                format!(
                    "Spotify sorguyu reddetti ({status}) {}",
                    slice_text(&text, 120)
                )
                .trim()
                .to_string(),
            ));
        }
        let parsed: Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(_) => Value::Null,
        };
        let Some(data) = parsed.get("data").filter(|data| !data.is_null()) else {
            let detail = parsed
                .get("errors")
                .map(|errors| errors.to_string())
                .unwrap_or(text);
            return Err(RemoteError::new(format!(
                "Spotify yanıtı beklenmedik biçimde: {}",
                slice_text(&detail, 160)
            )));
        };
        return Ok(data.clone());
    }
}

fn best_cover(sources: Option<&Value>) -> String {
    let usable = sources
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter(|source| {
            source
                .get("url")
                .and_then(Value::as_str)
                .is_some_and(|url| !url.is_empty())
        })
        .collect::<Vec<_>>();
    if usable.is_empty() {
        return FALLBACK_COVER.to_string();
    }
    let sized = usable
        .iter()
        .filter(|source| source.get("width").and_then(Value::as_f64).is_some())
        .collect::<Vec<_>>();
    if !sized.is_empty() {
        return sized
            .iter()
            .max_by(|left, right| {
                left.get("width")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0)
                    .total_cmp(&right.get("width").and_then(Value::as_f64).unwrap_or(0.0))
            })
            .and_then(|source| source.get("url").and_then(Value::as_str))
            .unwrap_or(FALLBACK_COVER)
            .to_string();
    }
    usable
        .iter()
        .find(|source| {
            source
                .get("url")
                .and_then(Value::as_str)
                .is_some_and(|url| url.contains(LARGE_COVER_MARK))
        })
        .or_else(|| usable.first())
        .and_then(|source| source.get("url").and_then(Value::as_str))
        .unwrap_or(FALLBACK_COVER)
        .to_string()
}

fn map_pathfinder_track(track: &Value) -> Option<Value> {
    let uri = track.get("uri").and_then(Value::as_str).unwrap_or_default();
    let id = track
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .or_else(|| uri.strip_prefix("spotify:track:").map(str::to_string))?;
    let title = track
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())?;
    let artist = track
        .get("artists")
        .and_then(|artists| artists.get("items"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|item| {
            item.get("profile")
                .and_then(|profile| profile.get("name"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>()
        .join(", ");
    let artist = if artist.is_empty() {
        "Bilinmeyen sanatçı".to_string()
    } else {
        artist
    };
    let album = track
        .get("albumOfTrack")
        .and_then(|album| album.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("Spotify");
    let milliseconds = track
        .get("duration")
        .or_else(|| track.get("trackDuration"))
        .and_then(|duration| duration.get("totalMilliseconds"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let duration = if milliseconds > 0.0 {
        (milliseconds / 1000.0).round()
    } else {
        0.0
    };
    let cover = best_cover(
        track
            .get("albumOfTrack")
            .and_then(|album| album.get("coverArt"))
            .and_then(|cover| cover.get("sources")),
    );
    Some(json!({
        "id":format!("spotify-{id}"),"title":title,"artist":artist,"album":album,
        "duration":crate::settings_api::js_number(duration),"cover":cover,"source":"spotify",
        "externalUrl":format!("https://open.spotify.com/track/{id}"),"previewUrl":null
    }))
}

fn search_flags() -> Value {
    json!({"numberOfTopResults":5,"includeAudiobooks":false,"includePreReleases":false,"includeLocalConcertsField":false,"includeArtistHasConcertsField":false})
}

pub struct SpotifySearchPage {
    pub tracks: Vec<Value>,
    pub next_offset: Option<u64>,
}

pub async fn search_spotify_tracks(
    state: &SpotifyState,
    query: &str,
    offset: u64,
    limit: u64,
) -> RemoteResult<SpotifySearchPage> {
    let mut variables = json!({"searchTerm":query,"offset":offset,"limit":limit});
    variables
        .as_object_mut()
        .unwrap()
        .extend(search_flags().as_object().unwrap().clone());
    let data = pathfinder(state, "searchTracks", variables).await?;
    let page = data
        .get("searchV2")
        .and_then(|search| search.get("tracksV2"));
    let items = page
        .and_then(|page| page.get("items"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let tracks = items
        .iter()
        .filter_map(|entry| {
            map_pathfinder_track(
                entry
                    .get("item")
                    .and_then(|item| item.get("data"))
                    .unwrap_or(&Value::Null),
            )
        })
        .collect::<Vec<_>>();
    let cursor = page
        .and_then(|page| page.get("pagingInfo"))
        .and_then(|paging| paging.get("nextOffset"))
        .and_then(Value::as_u64);
    let next = cursor
        .filter(|next| *next > offset)
        .unwrap_or(offset + limit);
    let total = page
        .and_then(|page| page.get("totalCount"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    Ok(SpotifySearchPage {
        next_offset: if !tracks.is_empty() && next < total {
            Some(next)
        } else {
            None
        },
        tracks,
    })
}

fn normalize_name(value: &str) -> String {
    value
        .chars()
        .map(|character| match character {
            'I' => 'ı',
            'İ' => 'i',
            other => other,
        })
        .collect::<String>()
        .to_lowercase()
        .nfkd()
        .filter(|character| !unicode_normalization::char::is_combining_mark(*character))
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

fn letters_only(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            if character.is_alphanumeric() {
                character
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string()
}

fn compact_name(value: &str) -> String {
    normalize_name(value)
        .chars()
        .filter(|character| character.is_alphanumeric())
        .collect()
}

fn placeholder_artist(value: &str) -> bool {
    let normalized = normalize_name(value).replace('ı', "i");
    matches!(
        normalized.as_str(),
        "" | "bilinmeyen sanatci"
            | "unknown artist"
            | "youtube"
            | "various artists"
            | "cesitli sanatcilar"
    )
}

fn similar_seed_names(artist: &str) -> Vec<String> {
    let topic = Regex::new(r"(?i)\s*-\s*topic$").unwrap();
    let vevo = Regex::new(r"(?i)\s*vevo$").unwrap();
    let official = Regex::new(r"(?i)\s+(?:official|resmi)(?:\s+(?:channel|kanal[ıi]?))?$").unwrap();
    let cleaned = official
        .replace(&vevo.replace(&topic.replace(artist.trim(), ""), ""), "")
        .trim()
        .to_string();
    if cleaned.is_empty() || placeholder_artist(&cleaned) {
        return Vec::new();
    }
    let parts = cleaned.split(',').map(str::trim).collect::<Vec<_>>();
    let lead_pair = parts.iter().take(2).copied().collect::<Vec<_>>().join(", ");
    let lead = parts.first().copied().unwrap_or_default();
    let mut names = Vec::new();
    for name in [cleaned.clone(), lead_pair, lead.to_string()] {
        if !name.is_empty() && !placeholder_artist(&name) && !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

async fn artist_overview(
    state: &SpotifyState,
    uri: &str,
) -> RemoteResult<(Vec<Value>, Vec<String>)> {
    let data = pathfinder(
        state,
        "queryArtistOverview",
        json!({"uri":uri,"locale":"","includePrerelease":false}),
    )
    .await?;
    let artist = data.get("artistUnion").unwrap_or(&Value::Null);
    let top = artist
        .get("discography")
        .and_then(|discography| discography.get("topTracks"))
        .and_then(|top| top.get("items"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|entry| map_pathfinder_track(entry.get("track").unwrap_or(&Value::Null)))
        .collect::<Vec<_>>();
    let related = artist
        .get("relatedContent")
        .and_then(|content| content.get("relatedArtists"))
        .and_then(|related| related.get("items"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|entry| entry.get("uri").and_then(Value::as_str).map(str::to_string))
        .collect::<Vec<_>>();
    Ok((top, related))
}

/// Real `stats.topCities` and `monthlyListeners` for an exactly matched artist.
/// Wrapped's Audio Twin skips this optional section when Spotify has no answer.
pub(crate) async fn artist_city_stats(
    state: &SpotifyState,
    artist: &str,
) -> RemoteResult<Option<Value>> {
    let mut variables = json!({"searchTerm":artist,"offset":0,"limit":5});
    variables
        .as_object_mut()
        .unwrap()
        .extend(search_flags().as_object().unwrap().clone());
    let found = pathfinder(state, "searchArtists", variables).await?;
    let wanted = compact_name(artist);
    let uri = found
        .get("searchV2")
        .and_then(|search| search.get("artists"))
        .and_then(|artists| artists.get("items"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .find(|entry| {
            entry
                .get("data")
                .and_then(|data| data.get("profile"))
                .and_then(|profile| profile.get("name"))
                .and_then(Value::as_str)
                .map(compact_name)
                .is_some_and(|name| name == wanted)
        })
        .and_then(|entry| {
            entry
                .get("data")
                .and_then(|data| data.get("uri"))
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    let Some(uri) = uri else {
        return Ok(None);
    };
    let data = pathfinder(
        state,
        "queryArtistOverview",
        json!({"uri":uri,"locale":"","includePrerelease":false}),
    )
    .await?;
    Ok(data
        .get("artistUnion")
        .and_then(|artist| artist.get("stats"))
        .cloned())
}

async fn spotify_similar_tracks(state: &SpotifyState, artist: &str) -> RemoteResult<Vec<Value>> {
    let names = similar_seed_names(artist);
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let wanted = names
        .iter()
        .map(|name| compact_name(name))
        .collect::<HashSet<_>>();
    let mut uri = None;
    for name in &names {
        let mut variables = json!({"searchTerm":name,"offset":0,"limit":5});
        variables
            .as_object_mut()
            .unwrap()
            .extend(search_flags().as_object().unwrap().clone());
        let found = pathfinder(state, "searchArtists", variables).await?;
        let matches = found
            .get("searchV2")
            .and_then(|search| search.get("artists"))
            .and_then(|artists| artists.get("items"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[])
            .iter()
            .find(|entry| {
                let name = entry
                    .get("data")
                    .and_then(|data| data.get("profile"))
                    .and_then(|profile| profile.get("name"))
                    .and_then(Value::as_str)
                    .map(compact_name);
                name.is_some_and(|name| wanted.contains(&name))
            })
            .and_then(|entry| {
                entry
                    .get("data")
                    .and_then(|data| data.get("uri"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
        if let Some(found) = matches.filter(|value| !value.is_empty()) {
            uri = Some(found);
            break;
        }
    }
    let Some(uri) = uri else {
        return Ok(Vec::new());
    };
    let (own, related) = artist_overview(state, &uri).await?;
    let related_pages =
        futures_util::future::join_all(related.iter().take(3).map(|related_uri| async move {
            match artist_overview(state, related_uri).await {
                Ok((tracks, _)) => tracks,
                Err(_) => Vec::new(),
            }
        }))
        .await;
    let mut ordered = own;
    let longest = related_pages.iter().map(Vec::len).max().unwrap_or(0);
    for index in 0..longest {
        for page in &related_pages {
            if let Some(track) = page.get(index) {
                ordered.push(track.clone());
            }
        }
    }
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for track in ordered {
        let id = track
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if !seen.insert(id) {
            continue;
        }
        merged.push(track);
        if merged.len() >= MAX_SIMILAR_TRACKS {
            break;
        }
    }
    Ok(merged)
}

fn trailing_phrase(words: &[&str]) -> bool {
    if words.len() < 2 {
        return false;
    }
    matches!(
        (words[words.len() - 2], words[words.len() - 1]),
        ("sped", "up")
            | ("speed", "up")
            | ("8d", "audio")
            | ("bass", "boost")
            | ("bass", "boosted")
            | ("lo", "fi")
            | ("music", "video")
            | ("lyric", "video")
    )
}

fn trailing_word(word: &str) -> bool {
    matches!(
        word,
        "slowed"
            | "reverb"
            | "nightcore"
            | "daycore"
            | "remix"
            | "remixed"
            | "remaster"
            | "remastered"
            | "live"
            | "acoustic"
            | "edit"
            | "version"
            | "instrumental"
            | "karaoke"
            | "cover"
            | "8d"
            | "boost"
            | "boosted"
            | "lofi"
            | "extended"
            | "radio"
            | "mix"
            | "original"
            | "demo"
            | "official"
            | "audio"
            | "video"
            | "lyric"
            | "lyrics"
            | "visualizer"
            | "tiktok"
            | "super"
            | "ultra"
            | "phonk"
            | "and"
    )
}

fn strip_trailing_version(value: &str) -> String {
    let mut words = value
        .split(' ')
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>();
    while !words.is_empty() {
        if trailing_phrase(&words) {
            words.truncate(words.len() - 2);
            continue;
        }
        if trailing_word(words[words.len() - 1]) {
            words.pop();
            continue;
        }
        break;
    }
    words.join(" ")
}

fn descriptor_segment(part: &str) -> bool {
    let words = letters_only(part);
    if words.is_empty() {
        return true;
    }
    if Regex::new(r"^(?:from|taken from|live at|live from|recorded)\b")
        .unwrap()
        .is_match(&words)
    {
        return true;
    }
    words.split(' ').all(|word| {
        word.bytes().all(|byte| byte.is_ascii_digit())
            || matches!(
                word,
                "slowed"
                    | "reverb"
                    | "sped"
                    | "speed"
                    | "up"
                    | "nightcore"
                    | "daycore"
                    | "remix"
                    | "remixed"
                    | "remaster"
                    | "remastered"
                    | "live"
                    | "acoustic"
                    | "edit"
                    | "version"
                    | "instrumental"
                    | "karaoke"
                    | "cover"
                    | "8d"
                    | "bass"
                    | "boost"
                    | "boosted"
                    | "lo"
                    | "fi"
                    | "lofi"
                    | "extended"
                    | "radio"
                    | "mix"
                    | "original"
                    | "demo"
                    | "official"
                    | "audio"
                    | "video"
                    | "music"
                    | "lyric"
                    | "lyrics"
                    | "visualizer"
                    | "tiktok"
                    | "super"
                    | "ultra"
                    | "phonk"
                    | "and"
                    | "single"
                    | "mono"
                    | "stereo"
                    | "bonus"
                    | "track"
                    | "deluxe"
                    | "edition"
                    | "anniversary"
                    | "expanded"
                    | "the"
                    | "mixed"
                    | "explicit"
                    | "clean"
                    | "session"
                    | "take"
            )
    })
}

fn fold_title(value: &str) -> String {
    value
        .to_lowercase()
        .nfkd()
        .filter(|character| !unicode_normalization::char::is_combining_mark(*character))
        .collect::<String>()
        .replace('ı', "i")
}

fn clean_title_part(value: &str) -> String {
    let letters = format!(" {}", letters_only(value));
    let featuring = Regex::new(r"\s+(?:feat|ft|featuring)\s.*$")
        .unwrap()
        .replace(&letters, "");
    strip_trailing_version(&featuring).trim().to_string()
}

fn song_title_info(title: &str) -> (Vec<String>, bool) {
    let folded = fold_title(title);
    let unbracketed = Regex::new(r"[\(\[\{][^)\]}]*[)\]}]")
        .unwrap()
        .replace_all(&folded, " ")
        .to_string();
    let mut keys = Vec::new();
    let whole = clean_title_part(&unbracketed);
    if !whole.is_empty() {
        keys.push(whole.clone());
    }
    let segments = Regex::new(r"\s+[-–—|:~]\s+")
        .unwrap()
        .split(&unbracketed)
        .collect::<Vec<_>>();
    if segments.len() > 1 {
        for (index, part) in segments.iter().enumerate() {
            let cleaned = clean_title_part(part);
            if cleaned.is_empty() || (index > 0 && descriptor_segment(part)) {
                continue;
            }
            if !keys.contains(&cleaned) {
                keys.push(cleaned);
            }
        }
    }
    if keys.is_empty() {
        let raw = {
            let unbracketed = letters_only(&unbracketed);
            if unbracketed.is_empty() {
                letters_only(&folded)
            } else {
                unbracketed
            }
        };
        if !raw.is_empty() {
            keys.push(raw);
        }
    }
    let plain = unbracketed == folded && segments.len() == 1 && whole == letters_only(&folded);
    (keys, plain)
}

fn artist_names(artist: &str) -> Vec<String> {
    Regex::new(r",|&|/|;|\s+(?:feat\.?|ft\.?|featuring|x|ve|and|with)\s+")
        .unwrap()
        .split(&fold_title(artist))
        .filter_map(|part| {
            let cleaned = Regex::new(r"\s*-\s*topic\s*$").unwrap().replace(part, "");
            let cleaned = Regex::new(r"vevo\s*$").unwrap().replace(&cleaned, "");
            let name = letters_only(&cleaned);
            if placeholder_artist(&name) {
                None
            } else {
                Some(name)
            }
        })
        .collect()
}

fn artist_trusted(track: &Value) -> bool {
    if track.get("artistUnverified").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    if matches!(
        track
            .get("source")
            .or_else(|| track.get("origin"))
            .and_then(Value::as_str),
        Some("youtube")
    ) {
        return false;
    }
    !artist_names(
        track
            .get("artist")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )
    .is_empty()
}

fn artists_overlap(left: &[String], right: &[String]) -> bool {
    left.iter().any(|a| {
        right.iter().any(|b| {
            a == b
                || format!(" {a} ").contains(&format!(" {b} "))
                || format!(" {b} ").contains(&format!(" {a} "))
        })
    })
}

fn add_known_song(songs: &mut HashMap<String, Vec<(bool, bool, Vec<String>)>>, track: &Value) {
    let (keys, plain) = song_title_info(
        track
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let trusted = artist_trusted(track);
    let artists = artist_names(
        track
            .get("artist")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    for key in keys {
        songs
            .entry(key)
            .or_default()
            .push((plain, trusted, artists.clone()));
    }
}

fn exclude_library_songs(similar: &[Value], known: &[Value]) -> Vec<Value> {
    let mut songs: HashMap<String, Vec<(bool, bool, Vec<String>)>> = HashMap::new();
    for track in known {
        add_known_song(&mut songs, track);
    }
    let mut kept = Vec::new();
    for track in similar {
        let title = track
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if title.trim().is_empty() {
            continue;
        }
        let (keys, plain) = song_title_info(title);
        let trusted = artist_trusted(track);
        let artists = artist_names(
            track
                .get("artist")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        );
        let duplicate = keys.iter().any(|key| {
            songs.get(key).is_some_and(|known| {
                known
                    .iter()
                    .any(|(known_plain, known_trusted, known_artists)| {
                        !plain
                            || !known_plain
                            || !trusted
                            || !known_trusted
                            || artists_overlap(&artists, known_artists)
                    })
            })
        });
        if duplicate {
            continue;
        }
        add_known_song(&mut songs, track);
        kept.push(track.clone());
    }
    kept
}

async fn spotify_similar(
    request: Request<Incoming>,
    state: &SpotifyState,
) -> Response<ResponseBody> {
    let pairs = url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .into_owned()
        .collect::<Vec<_>>();
    let get = |name: &str| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
            .unwrap_or_default()
    };
    let cap = |value: String| value.trim().chars().take(200).collect::<String>();
    let artist = cap(get("artist"));
    let title = cap(get("title"));
    let limit = get("limit")
        .parse::<i64>()
        .ok()
        .map(|value| value.clamp(1, 30) as usize)
        .unwrap_or(12);
    if artist.is_empty() {
        return json_response(StatusCode::OK, json!({"results":[]}), false);
    }
    let key = artist
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let cached = state
        .similar_cache
        .lock()
        .unwrap()
        .iter()
        .find(|(artist, _, expires)| *artist == key && *expires > now_ms())
        .cloned();
    let candidates = match cached {
        Some((_, candidates, _)) => candidates,
        None => match spotify_similar_tracks(state, &artist).await {
            Ok(candidates) => {
                let ttl = if candidates.is_empty() {
                    300_000
                } else {
                    3_600_000
                };
                let mut cache = state.similar_cache.lock().unwrap();
                cache.retain(|(artist, _, _)| *artist != key);
                cache.retain(|(_, _, expires)| *expires > now_ms());
                cache.push_back((key.clone(), candidates.clone(), now_ms() + ttl));
                while cache.len() > 200 {
                    cache.pop_front();
                }
                candidates
            }
            Err(_) => {
                return json_response(
                    StatusCode::BAD_GATEWAY,
                    json!({"results":[],"error":"Benzer sarkilar simdilik alinamiyor."}),
                    false,
                )
            }
        },
    };
    let seed = if title.is_empty() {
        Vec::new()
    } else {
        vec![json!({"title":title,"artist":artist,"artistUnverified":true})]
    };
    let results = exclude_library_songs(&candidates, &seed)
        .into_iter()
        .take(limit)
        .collect::<Vec<_>>();
    json_response(StatusCode::OK, json!({"results":results}), false)
}

async fn fetch_spotify_playlist_web(
    state: &SpotifyState,
    playlist_id: &str,
) -> RemoteResult<Value> {
    let uri = format!("spotify:playlist:{playlist_id}");
    let mut offset = 0u64;
    let mut name = "Spotify playlist".to_string();
    let mut cover = String::new();
    let mut total = 0u64;
    let mut all_tracks = Vec::new();
    let mut seen = HashSet::new();
    loop {
        let data = pathfinder(
            state,
            "fetchPlaylist",
            json!({"uri":uri,"offset":offset,"limit":100,"enableWatchFeedEntrypoint":false}),
        )
        .await?;
        let Some(playlist) = data.get("playlistV2") else {
            break;
        };
        if playlist.get("__typename").and_then(Value::as_str) == Some("NotFound") {
            return Err(RemoteError::new("Spotify listesi bulunamadı ya da gizli."));
        }
        if offset == 0 {
            if let Some(value) = playlist
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                name = value.to_string();
            }
            cover = best_cover(
                playlist
                    .get("images")
                    .and_then(|images| images.get("items"))
                    .and_then(|items| items.get(0))
                    .and_then(|item| item.get("sources")),
            );
            if let Some(value) = playlist
                .get("content")
                .and_then(|content| content.get("totalCount"))
                .and_then(Value::as_u64)
            {
                total = value;
            }
        }
        let items = playlist
            .get("content")
            .and_then(|content| content.get("items"))
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if items.is_empty() {
            break;
        }
        let mut added = false;
        for entry in items {
            let raw = entry
                .get("itemV2")
                .and_then(|item| item.get("data"))
                .or_else(|| entry.get("item").and_then(|item| item.get("data")))
                .unwrap_or(&Value::Null);
            if let Some(track) = map_pathfinder_track(raw) {
                let id = track
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if seen.insert(id) {
                    all_tracks.push(track);
                    added = true;
                }
            }
        }
        if let Some(reported) = playlist
            .get("content")
            .and_then(|content| content.get("totalCount"))
            .and_then(Value::as_u64)
        {
            if reported > total {
                total = reported;
            }
        }
        offset += items.len() as u64;
        if (total > 0 && offset >= total) || !added || items.len() < 100 {
            break;
        }
    }
    Ok(
        json!({"name":name,"cover":if cover.is_empty() { FALLBACK_COVER.to_string() } else { cover },"tracks":all_tracks,"totalCount":total.max(all_tracks.len() as u64)}),
    )
}

fn map_web_playlist_tracks(tracks: &[Value]) -> Vec<Value> {
    tracks
        .iter()
        .map(|track| {
            let id = track.get("id").and_then(Value::as_str).unwrap_or_default();
            json!({
                "id":id,"source":"spotify","spotifyId":id.trim_start_matches("spotify-"),
                "spotifyUrl":track.get("externalUrl").and_then(Value::as_str).unwrap_or_default(),
                "title":track.get("title").and_then(Value::as_str).unwrap_or_default(),
                "artist":track.get("artist").and_then(Value::as_str).unwrap_or_default(),
                "album":track.get("album").and_then(Value::as_str).unwrap_or_default(),
                "duration":track.get("duration").cloned().unwrap_or(json!(0)),
                "cover":track.get("cover").and_then(Value::as_str).unwrap_or_default()
            })
        })
        .collect()
}

fn parse_spotify_script_output(stdout: &str) -> RemoteResult<Value> {
    let line = stdout
        .trim()
        .lines()
        .filter(|line| !line.is_empty())
        .last()
        .unwrap_or_default();
    let parsed: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(_) => {
            return Err(RemoteError::new(
                "Liste okunamadı: python veya spotDL çalıştırılamadı.",
            ))
        }
    };
    if !parsed.is_object() {
        return Err(RemoteError::new(
            "Liste okunamadı: python veya spotDL çalıştırılamadı.",
        ));
    }
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let detail = parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| slice_text(value, 200))
            .unwrap_or_else(|| "Spotify playlist okunamadı.".to_string());
        return Err(RemoteError::new(format!("Liste okunamadı: {detail}")));
    }
    let name = parsed
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("Spotify playlist");
    let cover = parsed
        .get("cover")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let tracks = parsed
        .get("tracks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter(|track| {
            track.get("id").and_then(Value::as_str).is_some()
                && track.get("title").and_then(Value::as_str).is_some()
                && track.get("artist").and_then(Value::as_str).is_some()
                && track.get("album").and_then(Value::as_str).is_some()
                && track.get("duration").and_then(Value::as_f64).is_some()
                && track.get("url").and_then(Value::as_str).is_some()
        })
        .cloned()
        .collect::<Vec<_>>();
    Ok(json!({"name":name,"cover":cover,"tracks":tracks}))
}

fn map_spotify_script_tracks(tracks: &[Value], playlist_cover: &str) -> Vec<Value> {
    let fallback = if playlist_cover.is_empty() {
        FALLBACK_COVER
    } else {
        playlist_cover
    };
    tracks.iter().filter_map(|track| {
        let id = track.get("id").and_then(Value::as_str).unwrap_or_default();
        let title = track.get("title").and_then(Value::as_str).unwrap_or_default();
        if id.is_empty() || title.is_empty() { return None; }
        let artist = track.get("artist").and_then(Value::as_str).filter(|value| !value.is_empty()).unwrap_or("Bilinmeyen sanatçı");
        let album = track.get("album").and_then(Value::as_str).filter(|value| !value.is_empty()).unwrap_or("Spotify");
        let duration = track.get("duration").and_then(Value::as_f64).unwrap_or(0.0).round();
        let cover = track.get("cover").and_then(Value::as_str).filter(|value| !value.is_empty()).unwrap_or(fallback);
        let url = track.get("url").and_then(Value::as_str).filter(|value| !value.is_empty()).map(str::to_string)
            .unwrap_or_else(|| format!("https://open.spotify.com/track/{id}"));
        Some(json!({
            "id":format!("spotify-{id}"),"source":"spotify","spotifyId":id,"spotifyUrl":url,
            "title":title,"artist":artist,"album":album,"duration":crate::settings_api::js_number(duration),"cover":cover
        }))
    }).collect()
}

fn script_path(root: &Path) -> PathBuf {
    env::var("TURKIFY_SCRIPTS_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("app").join("scripts"))
        .join("spotify-playlist.py")
}

async fn kill_spotify_script_child(child: &mut tokio::process::Child) {
    if let Some(pid) = child.id() {
        crate::process_api::terminate_pid_tree(pid);
    }
    let _ = child.kill().await;
}

async fn run_spotify_script(root: &Path, playlist_id: &str) -> RemoteResult<String> {
    // `TURKIFY_PYTHON` wins; otherwise the bundled wrapper, `python`, then
    // `python3` (the interpreter the README/installer actually provide).
    let mut candidates = Vec::new();
    if let Ok(command) = env::var("TURKIFY_PYTHON") {
        let command = command.trim().to_string();
        if !command.is_empty() {
            candidates.push(command);
        }
    }
    if candidates.is_empty() {
        if let Some(tools) = env::var_os("TURKIFY_TOOLS_DIR") {
            let candidate = PathBuf::from(tools)
                .join("python")
                .join(crate::executable_name("python"));
            if candidate.is_file() {
                candidates.push(candidate.to_string_lossy().into_owned());
            }
        }
        candidates.push("python".to_string());
        #[cfg(unix)]
        candidates.push("python3".to_string());
    }
    let mut child = None;
    for python in candidates {
        let mut command = tokio::process::Command::new(python);
        command
            .arg(script_path(root))
            .arg(playlist_id)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        #[cfg(unix)]
        command.process_group(0);
        match command.spawn() {
            Ok(spawned) => {
                child = Some(spawned);
                break;
            }
            Err(_) => continue,
        }
    }
    let Some(mut child) = child else {
        return Err(RemoteError::new(
            "Liste okunamadı: python veya spotDL çalıştırılamadı.",
        ));
    };
    let mut stdout = child.stdout.take().expect("stdout piped");
    let mut stderr = child.stderr.take().expect("stderr piped");
    // Drain stderr while stdout is consumed; otherwise a chatty child fills
    // the pipe and both sides wait until the 90 s timeout.
    let stderr_task = tauri::async_runtime::spawn(async move {
        let mut bytes = Vec::new();
        let _ = tokio::io::AsyncReadExt::read_to_end(&mut stderr, &mut bytes).await;
        bytes
    });
    let process = async {
        let mut output = Vec::new();
        let mut buffer = [0u8; 64 * 1024];
        let mut too_large = false;
        loop {
            match tokio::io::AsyncReadExt::read(&mut stdout, &mut buffer).await {
                Ok(0) => break,
                Ok(count) => {
                    output.extend_from_slice(&buffer[..count]);
                    if output.len() > 20_000_000 {
                        too_large = true;
                        kill_spotify_script_child(&mut child).await;
                        break;
                    }
                }
                Err(_) => {
                    return Err(RemoteError::new(
                        "Liste okunamadı: python veya spotDL çalıştırılamadı.",
                    ))
                }
            }
        }
        let status = child.wait().await;
        let _ = stderr_task.await;
        Ok::<_, RemoteError>((output, status, too_large))
    };
    let (stdout, status, too_large) =
        match tokio::time::timeout(Duration::from_secs(90), process).await {
            Ok(result) => result?,
            Err(_) => {
                kill_spotify_script_child(&mut child).await;
                return Err(RemoteError::new(
                    "Liste okunamadı: işlem zaman aşımına uğradı.",
                ));
            }
        };
    if too_large {
        return Err(RemoteError::new("Liste okunamadı: çıktı çok büyük."));
    }
    let text = String::from_utf8_lossy(&stdout).into_owned();
    if status.map(|status| !status.success()).unwrap_or(true) && text.trim().is_empty() {
        return Err(RemoteError::new(
            "Liste okunamadı: python veya spotDL çalıştırılamadı.",
        ));
    }
    Ok(text)
}

fn extract_spotify_id(value: &str, kind: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let regex = Regex::new(&format!(
        r"(?:{kind}[/:])([A-Za-z0-9]{{10,40}})(?:[/?&#]|$)"
    ))
    .ok()?;
    if let Some(id) = regex
        .captures(trimmed)
        .and_then(|captures| captures.get(1).map(|match_| match_.as_str().to_string()))
    {
        return Some(id);
    }
    Regex::new(r"^[A-Za-z0-9]{10,40}$")
        .ok()?
        .is_match(trimmed)
        .then_some(trimmed.to_string())
}

async fn spotify_playlist(
    request: Request<Incoming>,
    state: &SpotifyState,
    root: &Path,
) -> Response<ResponseBody> {
    let bytes = match http_body_util::Limited::new(request.into_body(), 1024 * 1024)
        .collect()
        .await
    {
        Ok(bytes) => bytes.to_bytes(),
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Geçerli bir Spotify playlist bağlantısı yapıştır."}),
                false,
            )
        }
    };
    let body: Value = match serde_json::from_slice(&bytes) {
        Ok(body) => body,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Geçerli bir Spotify playlist bağlantısı yapıştır."}),
                false,
            )
        }
    };
    let Some(id) = body
        .get("url")
        .and_then(Value::as_str)
        .and_then(|url| extract_spotify_id(url, "playlist"))
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error":"Geçerli bir Spotify playlist bağlantısı yapıştır."}),
            false,
        );
    };
    let mut name = "Spotify playlist".to_string();
    let mut cover = String::new();
    let mut tracks = Vec::new();
    let mut skipped = 0usize;
    let result = async {
        match run_spotify_script(root, &id).await {
            Ok(stdout) => {
                let fetched = parse_spotify_script_output(&stdout)?;
                if let Some(value) = fetched
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                {
                    name = value.to_string();
                }
                cover = fetched
                    .get("cover")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let raw = fetched
                    .get("tracks")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                tracks = map_spotify_script_tracks(raw, &cover);
                skipped = raw.len() - tracks.len();
                if (95..=100).contains(&raw.len()) {
                    if let Ok(web) = fetch_spotify_playlist_web(state, &id).await {
                        let web_tracks = web
                            .get("tracks")
                            .and_then(Value::as_array)
                            .map(Vec::as_slice)
                            .unwrap_or(&[]);
                        if web_tracks.len() > 100 {
                            if let Some(value) = web
                                .get("name")
                                .and_then(Value::as_str)
                                .filter(|value| !value.is_empty())
                            {
                                name = value.to_string();
                            }
                            if let Some(value) = web
                                .get("cover")
                                .and_then(Value::as_str)
                                .filter(|value| !value.is_empty())
                            {
                                cover = value.to_string();
                            }
                            tracks = map_web_playlist_tracks(web_tracks);
                            skipped = 0;
                        }
                    }
                }
            }
            Err(_) => {
                let web = fetch_spotify_playlist_web(state, &id).await?;
                if let Some(value) = web
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                {
                    name = value.to_string();
                }
                cover = web
                    .get("cover")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                tracks = map_web_playlist_tracks(
                    web.get("tracks")
                        .and_then(Value::as_array)
                        .map(Vec::as_slice)
                        .unwrap_or(&[]),
                );
                skipped = 0;
            }
        }
        Ok::<_, RemoteError>(())
    }
    .await;
    if let Err(error) = result {
        let message = error.message;
        if Regex::new(r"(?i)bulunamad[ıi]|not found|404|gizli")
            .unwrap()
            .is_match(&message)
        {
            return json_response(
                StatusCode::NOT_FOUND,
                json!({"error":"Liste bulunamadı ya da gizli. Public olduğundan emin ol."}),
                false,
            );
        }
        return json_response(StatusCode::BAD_GATEWAY, json!({"error":message}), false);
    }
    let mut body = json!({"id":id,"name":name,"tracks":tracks,"skipped":skipped});
    if !cover.is_empty() {
        let tracks = body.as_object_mut().unwrap().remove("tracks").unwrap();
        let skipped = body.as_object_mut().unwrap().remove("skipped").unwrap();
        let record = body.as_object_mut().unwrap();
        record.insert("cover".to_string(), json!(cover));
        record.insert("tracks".to_string(), tracks);
        record.insert("skipped".to_string(), skipped);
    }
    json_response(StatusCode::OK, body, false)
}

pub async fn handle_spotify_request(
    request: Request<Incoming>,
    state: &SpotifyState,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    let method = request.method().clone();
    let path = request.uri().path();
    match (method, path) {
        (Method::GET, "/api/spotify/similar") => Some(spotify_similar(request, state).await),
        (Method::POST, "/api/spotify/playlist") => {
            Some(spotify_playlist(request, state, root).await)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recorded_main_script_finds_search_chunk_and_operation() {
        let upstream: Value = serde_json::from_str(
            &std::fs::read_to_string(
                "../../_shell-test/faz5f-fixtures/spotify-search-tarkan/upstream-2.json",
            )
            .unwrap(),
        )
        .unwrap();
        let main = upstream.get("body").and_then(Value::as_str).unwrap();
        let url = find_chunk_url(main, "xpui-routes-search");
        assert_eq!(
            url.as_deref(),
            Some("https://open.spotifycdn.com/cdn/build/web-player/xpui-routes-search.0a0e7d45.js")
        );
        let chunk: Value = serde_json::from_str(
            &std::fs::read_to_string(
                "../../_shell-test/faz5f-fixtures/spotify-search-tarkan/upstream-3.json",
            )
            .unwrap(),
        )
        .unwrap();
        let mut hashes = HashMap::new();
        collect_operations(
            chunk.get("body").and_then(Value::as_str).unwrap(),
            &mut hashes,
        );
        assert!(hashes.contains_key("searchTracks"));
    }

    #[test]
    fn exclusion_accepts_recorded_candidate_titles() {
        let candidates: Vec<Value> = serde_json::from_str(
            &std::fs::read_to_string(
                "../../_shell-test/faz5f-fixtures/spotify-similar-tarkan/result.json",
            )
            .unwrap(),
        )
        .unwrap();
        let seed = vec![json!({"title":"Ölürüm Sana","artist":"Tarkan","artistUnverified":true})];
        let _ = exclude_library_songs(&candidates, &seed);
    }

    #[test]
    fn recorded_spotify_search_matches_next() {
        let text = std::fs::read_to_string(
            "../../_shell-test/faz5f-fixtures/spotify-search-tarkan/upstream-4.json",
        )
        .unwrap();
        let upstream: Value = serde_json::from_str(&text).unwrap();
        let payload: Value =
            serde_json::from_str(upstream.get("body").and_then(Value::as_str).unwrap()).unwrap();
        let page = payload
            .get("data")
            .and_then(|data| data.get("searchV2"))
            .and_then(|search| search.get("tracksV2"))
            .unwrap();
        let actual = page
            .get("items")
            .and_then(Value::as_array)
            .unwrap()
            .iter()
            .filter_map(|entry| {
                map_pathfinder_track(entry.get("item").and_then(|item| item.get("data")).unwrap())
            })
            .collect::<Vec<_>>();
        let expected: Value = serde_json::from_str(
            &std::fs::read_to_string(
                "../../_shell-test/faz5f-fixtures/spotify-search-tarkan/result.json",
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(json!(actual), expected.get("tracks").cloned().unwrap());
    }

    #[test]
    fn chunk_and_embed_parsing_is_defensive() {
        assert_eq!(
            parse_embed_session(
                r#"<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"state":{"settings":{"session":{"accessToken":"abc","accessTokenExpirationTimestampMs":123}}}}}}</script>"#
            ),
            Some(("abc".to_string(), Some(123)))
        );
        assert!(parse_embed_session("no data").is_none());
    }
}
