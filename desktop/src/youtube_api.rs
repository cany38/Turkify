use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use encoding_rs::WINDOWS_1254;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use regex::Regex;
use serde_json::{json, Map, Value};

use crate::media::ResponseBody;
use crate::remote_error::{now_ms, slice_text, RemoteError, RemoteResult};
use crate::settings_api::json_response;

const WEB_KEY: &str = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const CLIENT_VERSION: &str = "2.20240701.00.00";
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";
const FALLBACK_COVER: &str = "/covers/demo-01.svg";
const MAX_TRACK_SECONDS: u64 = 1800;
const MAX_PODCAST_SECONDS: u64 = 6 * 3600;
const MAX_PAGE_TRACKS: usize = 20;

pub struct YoutubeState {
    suggest_cache: Mutex<VecDeque<(String, Vec<String>, u64)>>,
}

impl YoutubeState {
    pub fn new() -> Self {
        Self {
            suggest_cache: Mutex::new(VecDeque::new()),
        }
    }
}

fn innertube_base() -> String {
    env::var("TURKIFY_YOUTUBE_INNERTUBE_BASE")
        .unwrap_or_else(|_| "https://www.youtube.com/youtubei/v1".to_string())
        .trim_end_matches('/')
        .to_string()
}

fn data_api_base() -> String {
    env::var("TURKIFY_YOUTUBE_DATA_API_BASE")
        .unwrap_or_else(|_| "https://www.googleapis.com/youtube/v3".to_string())
        .trim_end_matches('/')
        .to_string()
}

fn client_context() -> Value {
    json!({"client":{"clientName":"WEB","clientVersion":CLIENT_VERSION,"hl":"tr","gl":"TR"}})
}

fn timeout_error(error: &reqwest::Error, provider: &str) -> RemoteError {
    let reason = if error.is_timeout() {
        "zaman aşımı".to_string()
    } else {
        error.to_string()
    };
    RemoteError::new(format!("{provider} ({})", slice_text(&reason, 120)))
}

fn shared_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .build()
            .expect("YouTube HTTP client")
    })
}

async fn post_innertube(path: &str, body: Value) -> RemoteResult<Value> {
    let url = format!("{}/{path}?key={WEB_KEY}", innertube_base());
    let response = shared_client()
        .post(url)
        .timeout(Duration::from_secs(12))
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("Content-Type", "application/json")
        .header("Accept-Language", "tr-TR,tr;q=0.9,en;q=0.6")
        .json(&body)
        .send()
        .await
        .map_err(|error| timeout_error(&error, "YouTube'a ulaşılamadı"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(RemoteError::status(
            format!("YouTube {} döndürdü.", status.as_u16()),
            status.as_u16(),
        ));
    }
    let text = response
        .text()
        .await
        .map_err(|error| timeout_error(&error, "YouTube'a ulaşılamadı"))?;
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
}

fn as_array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn text_of(value: &Value) -> String {
    let Some(record) = value.as_object() else {
        return String::new();
    };
    if let Some(text) = record.get("simpleText").and_then(Value::as_str) {
        return text.trim().to_string();
    }
    as_array(record.get("runs").unwrap_or(&Value::Null))
        .iter()
        .filter_map(|run| run.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("")
        .trim()
        .to_string()
}

fn duration_of(value: &Value) -> u64 {
    let text = text_of(value);
    if text.is_empty() {
        return 0;
    }
    let mut total = 0u64;
    for part in text.split(':') {
        let Ok(number) = part.trim().parse::<u64>() else {
            return 0;
        };
        total = total.saturating_mul(60).saturating_add(number);
    }
    total
}

fn video_duration(video: &Value) -> u64 {
    let direct = duration_of(video.get("lengthText").unwrap_or(&Value::Null));
    if direct > 0 {
        return direct;
    }
    for overlay in as_array(video.get("thumbnailOverlays").unwrap_or(&Value::Null)) {
        if let Some(renderer) = overlay.get("thumbnailOverlayTimeStatusRenderer") {
            let duration = duration_of(renderer.get("text").unwrap_or(&Value::Null));
            if duration > 0 {
                return duration;
            }
        }
    }
    video
        .get("lengthSeconds")
        .and_then(|value| {
            value
                .as_str()
                .and_then(|text| text.parse::<u64>().ok())
                .or_else(|| value.as_u64())
        })
        .unwrap_or(0)
}

fn collect_videos(value: &Value, out: &mut Vec<Value>) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_videos(item, out);
            }
        }
        Value::Object(record) => {
            if let Some(video) = record
                .get("videoRenderer")
                .or_else(|| record.get("gridVideoRenderer"))
            {
                out.push(video.clone());
            }
            for value in record.values() {
                collect_videos(value, out);
            }
        }
        _ => {}
    }
}

fn first_continuation(value: &Value) -> Option<String> {
    match value {
        Value::Array(items) => items.iter().find_map(first_continuation),
        Value::Object(record) => {
            if let Some(token) = record
                .get("continuationCommand")
                .and_then(|command| command.get("token"))
                .and_then(Value::as_str)
            {
                if !token.is_empty() {
                    return Some(token.to_string());
                }
            }
            record.values().find_map(first_continuation)
        }
        _ => None,
    }
}

fn thumbnails_of(value: &Value) -> Vec<String> {
    as_array(value.get("thumbnails").unwrap_or(&Value::Null))
        .iter()
        .filter_map(|entry| entry.get("url").and_then(Value::as_str).map(str::to_string))
        .collect()
}

fn live_video(video: &Value) -> bool {
    for badge in as_array(video.get("badges").unwrap_or(&Value::Null)) {
        if badge
            .get("metadataBadgeRenderer")
            .and_then(|renderer| renderer.get("style"))
            .and_then(Value::as_str)
            == Some("BADGE_STYLE_TYPE_LIVE_NOW")
        {
            return true;
        }
    }
    for overlay in as_array(video.get("thumbnailOverlays").unwrap_or(&Value::Null)) {
        let Some(renderer) = overlay.get("thumbnailOverlayTimeStatusRenderer") else {
            continue;
        };
        if renderer.get("style").and_then(Value::as_str) == Some("LIVE") {
            return true;
        }
        let text = text_of(renderer.get("text").unwrap_or(&Value::Null)).to_uppercase();
        if text == "LIVE" || text == "CANLI" {
            return true;
        }
    }
    false
}

fn map_video(video: &Value, podcast: bool) -> Option<Value> {
    let id = video
        .get("videoId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let title = text_of(video.get("title").unwrap_or(&Value::Null));
    if id.is_empty() || title.is_empty() || live_video(video) {
        return None;
    }
    let duration = video_duration(video);
    let maximum = if podcast {
        MAX_PODCAST_SECONDS
    } else {
        MAX_TRACK_SECONDS
    };
    if duration > 0 && duration > maximum {
        return None;
    }
    let artist = ["ownerText", "longBylineText", "shortBylineText"]
        .iter()
        .map(|field| text_of(video.get(field).unwrap_or(&Value::Null)))
        .find(|text| !text.is_empty())
        .unwrap_or_else(|| "YouTube".to_string());
    let cover = thumbnails_of(video.get("thumbnail").unwrap_or(&Value::Null))
        .pop()
        .unwrap_or_else(|| FALLBACK_COVER.to_string());
    let mut track = json!({
        "id":format!("youtube-{id}"),"title":title,"artist":artist,"album":"YouTube",
        "duration":duration,"cover":cover,"source":"youtube","videoId":id,
        "externalUrl":format!("https://www.youtube.com/watch?v={id}")
    });
    if podcast {
        track
            .as_object_mut()
            .unwrap()
            .insert("podcast".to_string(), json!(true));
    }
    Some(track)
}

pub fn tracks_from_payload(payload: &Value, podcast: bool) -> Vec<Value> {
    if !payload.is_object() {
        return Vec::new();
    }
    let mut videos = Vec::new();
    collect_videos(payload, &mut videos);
    let mut tracks = Vec::new();
    let mut seen = HashSet::new();
    for video in videos {
        let Some(track) = map_video(&video, podcast) else {
            continue;
        };
        let id = track
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if !seen.insert(id) {
            continue;
        }
        tracks.push(track);
        if tracks.len() >= MAX_PAGE_TRACKS {
            break;
        }
    }
    tracks
}

fn parse_cursor(value: Option<&str>) -> Option<(&'static str, String)> {
    let value = value.filter(|value| !value.is_empty())?;
    if let Some(token) = value.strip_prefix("key:") {
        return Some(("key", token.to_string()));
    }
    if let Some(token) = value.strip_prefix("web:") {
        return Some(("web", token.to_string()));
    }
    Some(("web", value.to_string()))
}

pub struct YoutubeWebPage {
    pub tracks: Vec<Value>,
    pub next_token: Option<String>,
}

pub async fn search_youtube(
    query: &str,
    continuation: Option<&str>,
    podcast: bool,
) -> RemoteResult<YoutubeWebPage> {
    let term = query.trim();
    let cursor = parse_cursor(continuation);
    if cursor.as_ref().is_some_and(|(owner, _)| *owner != "web") {
        return Ok(YoutubeWebPage {
            tracks: Vec::new(),
            next_token: None,
        });
    }
    let web_cursor = cursor.and_then(|(_, token)| Some(token));
    if term.is_empty() && web_cursor.is_none() {
        return Ok(YoutubeWebPage {
            tracks: Vec::new(),
            next_token: None,
        });
    }
    let body = if let Some(continuation) = web_cursor {
        json!({"context":client_context(),"continuation":continuation})
    } else {
        json!({"context":client_context(),"query":term})
    };
    let payload = post_innertube("search", body).await?;
    let tracks = tracks_from_payload(&payload, podcast);
    let next_token = if tracks.is_empty() {
        None
    } else {
        first_continuation(&payload).map(|token| format!("web:{token}"))
    };
    Ok(YoutubeWebPage { tracks, next_token })
}

fn map_player_details(id: &str, details: &Value) -> Option<Value> {
    let title = details
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    if title.is_empty() {
        return None;
    }
    let artist = details
        .get("author")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("YouTube");
    let duration = details
        .get("lengthSeconds")
        .and_then(|value| {
            value
                .as_str()
                .and_then(|text| text.parse::<u64>().ok())
                .or_else(|| value.as_u64())
        })
        .unwrap_or(0);
    let cover = thumbnails_of(details.get("thumbnail").unwrap_or(&Value::Null))
        .pop()
        .unwrap_or_else(|| FALLBACK_COVER.to_string());
    Some(json!({
        "id":format!("youtube-{id}"),"title":title,"artist":artist,"album":"YouTube",
        "duration":duration,"cover":cover,"source":"youtube","videoId":id,
        "externalUrl":format!("https://www.youtube.com/watch?v={id}")
    }))
}

pub async fn lookup_youtube_video(video_id: &str) -> RemoteResult<Option<Value>> {
    let id = video_id.trim();
    if id.is_empty() {
        return Ok(None);
    }
    let payload = post_innertube(
        "player",
        json!({
            "context":client_context(),"videoId":id,"contentCheckOk":true,"racyCheckOk":true
        }),
    )
    .await?;
    let Some(details) = payload.get("videoDetails") else {
        return Ok(None);
    };
    Ok(map_player_details(id, details))
}

pub async fn trending_youtube(music: bool) -> RemoteResult<Vec<Value>> {
    match post_innertube(
        "browse",
        json!({
            "context":client_context(),"browseId":"FEtrending","params":"4gIOGgxtb3N0X3BvcHVsYXI="
        }),
    )
    .await
    {
        Ok(payload) => {
            let tracks = tracks_from_payload(&payload, false);
            if !tracks.is_empty() {
                return Ok(tracks);
            }
        }
        Err(error) if error.status == Some(400) => {}
        Err(error) => return Err(error),
    }
    let seeds: &[&str] = if music {
        &["müzik", "şarkı", "türkçe müzik"]
    } else {
        &["gündem", "haber", "trend"]
    };
    for seed in seeds {
        match post_innertube(
            "search",
            json!({
                "context":client_context(),"query":seed,"params":"CAMSBAgDEAE="
            }),
        )
        .await
        {
            Ok(payload) => {
                let tracks = tracks_from_payload(&payload, false);
                if !tracks.is_empty() {
                    return Ok(tracks);
                }
            }
            Err(error) if error.status == Some(400) => {}
            Err(error) => return Err(error),
        }
    }
    for seed in seeds {
        let page = search_youtube(seed, None, false).await?;
        if !page.tracks.is_empty() {
            return Ok(page.tracks);
        }
    }
    Ok(Vec::new())
}

fn iso_duration(value: &str) -> u64 {
    let Ok(regex) = Regex::new(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?") else {
        return 0;
    };
    let Some(captures) = regex.captures(value) else {
        return 0;
    };
    let number = |index| {
        captures
            .get(index)
            .and_then(|match_| match_.as_str().parse::<u64>().ok())
            .unwrap_or(0)
    };
    number(1) * 3600 + number(2) * 60 + number(3)
}

fn html_text(value: &Value) -> String {
    html_escape::decode_html_entities(value.as_str().unwrap_or_default())
        .trim()
        .to_string()
}

fn data_cover(value: &Value) -> String {
    value
        .get("high")
        .or_else(|| value.get("medium"))
        .or_else(|| value.get("default"))
        .and_then(|item| item.get("url"))
        .and_then(Value::as_str)
        .unwrap_or(FALLBACK_COVER)
        .to_string()
}

async fn data_get(
    path: &str,
    params: &[(&str, String)],
    timeout_seconds: u64,
) -> RemoteResult<reqwest::Response> {
    let url = reqwest::Url::parse(&format!("{}/{path}", data_api_base()))
        .map_err(|error| RemoteError::new(format!("YouTube Data API adresi geçersiz: {error}")))?;
    shared_client()
        .get(url)
        .timeout(Duration::from_secs(timeout_seconds))
        .query(params)
        .send()
        .await
        .map_err(|error| timeout_error(&error, "YouTube Data API'ye ulaşılamadı"))
}

fn quota_text(value: &str) -> bool {
    Regex::new(r"(?i)quota\s*exceeded|exceeded.*quota|dailyLimitExceeded|rateLimitExceeded|403.*quota|quota.*403")
        .map(|regex| regex.is_match(value)).unwrap_or(false)
}

pub fn is_quota_exceeded(error: &RemoteError) -> bool {
    quota_text(&error.message)
}

async fn data_durations(ids: &[String], api_key: &str) -> HashMap<String, u64> {
    if ids.is_empty() {
        return HashMap::new();
    }
    let Ok(response) = data_get(
        "videos",
        &[
            ("part", "contentDetails".to_string()),
            ("id", ids.join(",")),
            ("key", api_key.to_string()),
        ],
        10,
    )
    .await
    else {
        return HashMap::new();
    };
    if !response.status().is_success() {
        return HashMap::new();
    }
    let Ok(text) = response.text().await else {
        return HashMap::new();
    };
    let Ok(data) = serde_json::from_str::<Value>(&text) else {
        return HashMap::new();
    };
    as_array(data.get("items").unwrap_or(&Value::Null))
        .iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(Value::as_str)?.to_string();
            let duration = item
                .get("contentDetails")
                .and_then(|details| details.get("duration"))
                .and_then(Value::as_str)?;
            Some((id, iso_duration(duration)))
        })
        .collect()
}

pub struct YoutubeKeyPage {
    pub tracks: Vec<Value>,
    pub next_token: Option<String>,
    pub fell_back_to_web: bool,
    pub quota_exceeded: bool,
}

pub async fn search_youtube_with_key(
    query: &str,
    api_key: &str,
    page_token: Option<&str>,
    limit: u64,
    podcast: bool,
) -> RemoteResult<YoutubeKeyPage> {
    let cursor = parse_cursor(page_token);
    let key_cursor = cursor
        .as_ref()
        .and_then(|(owner, token)| (*owner == "key").then_some(token.clone()));
    let web_cursor = cursor.and_then(|(owner, _)| {
        (owner == "web").then_some(page_token.unwrap_or_default().to_string())
    });
    let mut params = vec![
        ("part", "snippet".to_string()),
        ("q", query.to_string()),
        ("type", "video".to_string()),
        ("maxResults", limit.to_string()),
        ("key", api_key.to_string()),
    ];
    if !podcast {
        params.push(("videoCategoryId", "10".to_string()));
    }
    if let Some(cursor) = key_cursor {
        params.push(("pageToken", cursor));
    }
    let response = data_get("search", &params, 10).await?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let page = search_youtube(query, web_cursor.as_deref(), podcast).await?;
        return Ok(YoutubeKeyPage {
            tracks: page.tracks,
            next_token: page.next_token,
            fell_back_to_web: true,
            quota_exceeded: quota_text(&text),
        });
    }
    if text.trim().is_empty() {
        let page = search_youtube(query, web_cursor.as_deref(), podcast).await?;
        return Ok(YoutubeKeyPage {
            tracks: page.tracks,
            next_token: page.next_token,
            fell_back_to_web: true,
            quota_exceeded: false,
        });
    }
    let data: Value = match serde_json::from_str(&text) {
        Ok(data) => data,
        Err(_) => {
            return Ok(YoutubeKeyPage {
                tracks: Vec::new(),
                next_token: None,
                fell_back_to_web: false,
                quota_exceeded: false,
            })
        }
    };
    if let Some(error) = data.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("YouTube Data API hatası.");
        let reasons = as_array(error.get("errors").unwrap_or(&Value::Null))
            .iter()
            .filter_map(|entry| entry.get("reason").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" ");
        if message.contains("quota") || reasons.contains("quotaExceeded") {
            let page = search_youtube(query, web_cursor.as_deref(), podcast).await?;
            return Ok(YoutubeKeyPage {
                tracks: page.tracks,
                next_token: page.next_token,
                fell_back_to_web: true,
                quota_exceeded: true,
            });
        }
        return Err(RemoteError::new(message));
    }
    let items = as_array(data.get("items").unwrap_or(&Value::Null));
    let ids = items
        .iter()
        .filter_map(|item| {
            item.get("id")
                .and_then(|id| id.get("videoId"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect::<Vec<_>>();
    let durations = data_durations(&ids, api_key).await;
    let mut tracks = Vec::new();
    for item in items {
        let Some(id) = item
            .get("id")
            .and_then(|id| id.get("videoId"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let snippet = item.get("snippet").unwrap_or(&Value::Null);
        let title = html_text(snippet.get("title").unwrap_or(&Value::Null));
        if title.is_empty()
            || snippet.get("liveBroadcastContent").and_then(Value::as_str) == Some("live")
        {
            continue;
        }
        let duration = durations.get(id).copied().unwrap_or(0);
        let maximum = if podcast {
            MAX_PODCAST_SECONDS
        } else {
            MAX_TRACK_SECONDS
        };
        if duration > 0 && duration > maximum {
            continue;
        }
        let artist = html_text(snippet.get("channelTitle").unwrap_or(&Value::Null));
        let artist = if artist.is_empty() {
            "YouTube".to_string()
        } else {
            artist
        };
        let cover = data_cover(snippet.get("thumbnails").unwrap_or(&Value::Null));
        let mut track = json!({
            "id":format!("youtube-{id}"),"title":title,"artist":artist,"album":"YouTube",
            "duration":duration,"cover":cover,"source":"youtube","videoId":id,
            "externalUrl":format!("https://www.youtube.com/watch?v={id}")
        });
        if podcast {
            track
                .as_object_mut()
                .unwrap()
                .insert("podcast".to_string(), json!(true));
        }
        tracks.push(track);
    }
    Ok(YoutubeKeyPage {
        tracks,
        next_token: data
            .get("nextPageToken")
            .and_then(Value::as_str)
            .map(|token| format!("key:{token}")),
        fell_back_to_web: false,
        quota_exceeded: false,
    })
}

pub async fn lookup_youtube_video_with_key(
    video_id: &str,
    api_key: &str,
) -> RemoteResult<Option<Value>> {
    let response = data_get(
        "videos",
        &[
            ("part", "snippet,contentDetails".to_string()),
            ("id", video_id.to_string()),
            ("key", api_key.to_string()),
        ],
        10,
    )
    .await?;
    if response.status().as_u16() == 403 || !response.status().is_success() {
        return lookup_youtube_video(video_id).await;
    }
    let text = response.text().await.unwrap_or_default();
    if text.trim().is_empty() {
        return lookup_youtube_video(video_id).await;
    }
    let data: Value = match serde_json::from_str(&text) {
        Ok(data) => data,
        Err(_) => return lookup_youtube_video(video_id).await,
    };
    if let Some(error) = data.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("YouTube Data API hatası.");
        let reasons = as_array(error.get("errors").unwrap_or(&Value::Null))
            .iter()
            .filter_map(|entry| entry.get("reason").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" ");
        if message.contains("quota") || reasons.contains("quotaExceeded") {
            return lookup_youtube_video(video_id).await;
        }
        return Err(RemoteError::new(message));
    }
    let Some(item) = as_array(data.get("items").unwrap_or(&Value::Null)).first() else {
        return Ok(None);
    };
    let Some(id) = item.get("id").and_then(Value::as_str) else {
        return Ok(None);
    };
    let snippet = item.get("snippet").unwrap_or(&Value::Null);
    let title = html_text(snippet.get("title").unwrap_or(&Value::Null));
    if title.is_empty() {
        return Ok(None);
    }
    let artist = html_text(snippet.get("channelTitle").unwrap_or(&Value::Null));
    let artist = if artist.is_empty() {
        "YouTube".to_string()
    } else {
        artist
    };
    let duration = item
        .get("contentDetails")
        .and_then(|details| details.get("duration"))
        .and_then(Value::as_str)
        .map(iso_duration)
        .unwrap_or(0);
    let cover = data_cover(snippet.get("thumbnails").unwrap_or(&Value::Null));
    Ok(Some(json!({
        "id":format!("youtube-{id}"),"title":title,"artist":artist,"album":"YouTube",
        "duration":duration,"cover":cover,"source":"youtube","videoId":id,
        "externalUrl":format!("https://www.youtube.com/watch?v={id}")
    })))
}

pub async fn trending_youtube_with_key(api_key: &str, music: bool) -> RemoteResult<Vec<Value>> {
    let mut params = vec![
        ("part", "snippet,contentDetails".to_string()),
        ("chart", "mostPopular".to_string()),
        ("regionCode", "TR".to_string()),
        ("maxResults", "24".to_string()),
        ("key", api_key.to_string()),
    ];
    if music {
        params.push(("videoCategoryId", "10".to_string()));
    }
    let response = data_get("videos", &params, 10).await?;
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if quota_text(&text) {
            return trending_youtube(music).await;
        }
        return Err(RemoteError::new(format!(
            "YouTube trend listesi reddedildi ({}).",
            status.as_u16()
        )));
    }
    let text = response.text().await.unwrap_or_default();
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let data: Value = match serde_json::from_str(&text) {
        Ok(data) => data,
        Err(_) => return Ok(Vec::new()),
    };
    if let Some(error) = data.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("YouTube Data API hatası.");
        let reasons = as_array(error.get("errors").unwrap_or(&Value::Null))
            .iter()
            .filter_map(|entry| entry.get("reason").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" ");
        if message.contains("quota") || reasons.contains("quotaExceeded") {
            return trending_youtube(music).await;
        }
        return Err(RemoteError::new(message));
    }
    let mut tracks = Vec::new();
    for item in as_array(data.get("items").unwrap_or(&Value::Null)) {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let snippet = item.get("snippet").unwrap_or(&Value::Null);
        let title = html_text(snippet.get("title").unwrap_or(&Value::Null));
        if title.is_empty() {
            continue;
        }
        let artist = html_text(snippet.get("channelTitle").unwrap_or(&Value::Null));
        let artist = if artist.is_empty() {
            "YouTube".to_string()
        } else {
            artist
        };
        let duration = item
            .get("contentDetails")
            .and_then(|details| details.get("duration"))
            .and_then(Value::as_str)
            .map(iso_duration)
            .unwrap_or(0);
        let cover = data_cover(snippet.get("thumbnails").unwrap_or(&Value::Null));
        tracks.push(json!({
            "id":format!("youtube-{id}"),"title":title,"artist":artist,"album":"YouTube",
            "duration":duration,"cover":cover,"source":"youtube","videoId":id,
            "externalUrl":format!("https://www.youtube.com/watch?v={id}")
        }));
    }
    Ok(tracks)
}

pub fn parse_youtube_video_id(value: &str) -> Option<String> {
    let raw = value.trim();
    let valid = |value: &str| {
        value.len() == 11
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    };
    if valid(raw) {
        return Some(raw.to_string());
    }
    let with_scheme = if Regex::new(r"(?i)^https?://").unwrap().is_match(raw) {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };
    let url = reqwest::Url::parse(&with_scheme).ok()?;
    let host = url
        .host_str()?
        .to_ascii_lowercase()
        .trim_start_matches("www.")
        .to_string();
    if host == "youtu.be" {
        let candidate = url.path_segments()?.next()?;
        return valid(candidate).then_some(candidate.to_string());
    }
    if !matches!(
        host.as_str(),
        "youtube.com" | "m.youtube.com" | "music.youtube.com"
    ) {
        return None;
    }
    if let Some(id) = url
        .query_pairs()
        .find(|(key, _)| key == "v")
        .map(|(_, value)| value.into_owned())
    {
        return valid(&id).then_some(id);
    }
    let mut parts = url.path_segments()?;
    let kind = parts.next()?;
    if !matches!(kind, "shorts" | "embed" | "live") {
        return None;
    }
    let id = parts.next()?;
    if id == "videoseries" {
        return None;
    }
    valid(id).then_some(id.to_string())
}

fn full_body(bytes: Bytes) -> ResponseBody {
    Full::new(bytes)
        .map_err(|never| match never {})
        .boxed_unsync()
}

fn decode_suggest(bytes: &[u8]) -> String {
    match String::from_utf8(bytes.to_vec()) {
        Ok(text) => text,
        Err(_) => WINDOWS_1254.decode(bytes).0.into_owned(),
    }
}

async fn suggest(state: &YoutubeState, query: &str) -> Vec<Value> {
    let key = query
        .chars()
        .map(|character| match character {
            'I' => 'ı',
            'İ' => 'i',
            other => other,
        })
        .collect::<String>()
        .to_lowercase();
    if let Some((_, values, expires)) = state
        .suggest_cache
        .lock()
        .unwrap()
        .iter()
        .find(|(cached, _, _)| *cached == key)
    {
        if *expires > now_ms() {
            return values.iter().map(|value| json!(value)).collect();
        }
    }
    let base = env::var("TURKIFY_SUGGEST_URL")
        .unwrap_or_else(|_| "https://suggestqueries.google.com/complete/search".to_string());
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_millis(2500))
        .build()
    {
        Ok(client) => client,
        Err(_) => return Vec::new(),
    };
    let response = client
        .get(base)
        .query(&[
            ("client", "firefox"),
            ("ds", "yt"),
            ("hl", "tr"),
            ("gl", "TR"),
            ("oe", "utf-8"),
            ("q", query),
        ])
        .send()
        .await;
    let Ok(response) = response else {
        return Vec::new();
    };
    if !response.status().is_success() {
        return Vec::new();
    }
    let Ok(bytes) = response.bytes().await else {
        return Vec::new();
    };
    let Ok(data) = serde_json::from_str::<Value>(&decode_suggest(&bytes)) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let suggestions = as_array(data.get(1).unwrap_or(&Value::Null))
        .iter()
        .filter_map(Value::as_str)
        .filter(|value| value.encode_utf16().count() <= 200)
        .filter(|value| seen.insert(value.to_string()))
        .take(8)
        .map(|value| json!(value))
        .collect::<Vec<_>>();
    let values = suggestions
        .iter()
        .filter_map(|value| value.as_str().map(str::to_string))
        .collect::<Vec<_>>();
    let mut cache = state.suggest_cache.lock().unwrap();
    cache.retain(|(cached, _, _)| *cached != key);
    if cache.len() >= 300 {
        cache.pop_front();
    }
    cache.push_back((key, values, now_ms() + 300_000));
    suggestions
}

fn request_query(request: &Request<Incoming>) -> Vec<(String, String)> {
    url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect()
}

fn js_parse_int(value: &str) -> Option<i64> {
    let text = value.trim_start();
    let (sign, rest) = match text.chars().next() {
        Some('-') => (-1, &text[1..]),
        Some('+') => (1, &text[1..]),
        _ => (1, text),
    };
    let digits = rest
        .chars()
        .take_while(char::is_ascii_digit)
        .collect::<String>();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|number| number * sign)
}

struct YoutubeFetchResult {
    results: Vec<Value>,
    error: Option<String>,
    next_page_token: Option<String>,
    used_backup_key: bool,
    needs_youtube_key: bool,
    youtube_quota_exceeded: bool,
}

fn provider_unreachable(error: &RemoteError) -> String {
    format!(
        "YouTube aramasına ulaşılamadı ({}). İnternet bağlantını kontrol edip tekrar dene.",
        slice_text(&error.message, 120)
    )
}

async fn fetch_youtube_search(
    query: &str,
    page_token: &str,
    api_key: &str,
    limit: u64,
    podcast: bool,
) -> YoutubeFetchResult {
    let key = api_key.trim();
    let keyless_failure;
    match search_youtube(
        query,
        (!page_token.is_empty()).then_some(page_token),
        podcast,
    )
    .await
    {
        Ok(page) if !page.tracks.is_empty() || key.is_empty() => {
            return YoutubeFetchResult {
                results: page.tracks,
                error: None,
                next_page_token: page.next_token,
                used_backup_key: false,
                needs_youtube_key: false,
                youtube_quota_exceeded: false,
            };
        }
        Ok(_) => keyless_failure = "anahtarsız yol sonuç döndürmedi".to_string(),
        Err(error) => {
            if key.is_empty() {
                return YoutubeFetchResult {
                    results: Vec::new(),
                    error: Some(format!("{} Kayıtlı yedek anahtar yok; Ayarlar'dan bir YouTube anahtarı ekleyebilirsin.", provider_unreachable(&error))),
                    next_page_token: None,
                    used_backup_key: false,
                    needs_youtube_key: true,
                    youtube_quota_exceeded: false,
                };
            }
            keyless_failure = error.message;
        }
    }
    match search_youtube_with_key(
        query,
        key,
        (!page_token.is_empty()).then_some(page_token),
        limit,
        podcast,
    )
    .await
    {
        Ok(page) => YoutubeFetchResult {
            results: page.tracks,
            error: None,
            next_page_token: page.next_token,
            used_backup_key: !page.fell_back_to_web,
            needs_youtube_key: false,
            youtube_quota_exceeded: page.quota_exceeded,
        },
        Err(error) => {
            let quota = is_quota_exceeded(&error);
            if quota {
                if let Ok(page) = search_youtube(
                    query,
                    (!page_token.is_empty()).then_some(page_token),
                    podcast,
                )
                .await
                {
                    return YoutubeFetchResult {
                        results: page.tracks,
                        error: None,
                        next_page_token: page.next_token,
                        used_backup_key: false,
                        needs_youtube_key: false,
                        youtube_quota_exceeded: true,
                    };
                }
            }
            YoutubeFetchResult {
                results: Vec::new(),
                error: Some(format!(
                    "Anahtarsız YouTube yolu başarısız ({}); yedek anahtar da başarısız ({}).",
                    slice_text(&keyless_failure, 120),
                    slice_text(&error.message, 160)
                )),
                next_page_token: None,
                used_backup_key: false,
                needs_youtube_key: false,
                youtube_quota_exceeded: quota,
            }
        }
    }
}

async fn mixed_search(
    request: Request<Incoming>,
    spotify: &crate::spotify_api::SpotifyState,
) -> Response<ResponseBody> {
    let pairs = request_query(&request);
    let has = |name: &str| pairs.iter().any(|(key, _)| key == name);
    let get = |name: &str| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    };
    let sources = get("sources").unwrap_or_else(|| "spotify,youtube".to_string());
    let spotify_selected = sources.split(',').any(|source| source == "spotify");
    let podcast = sources.split(',').any(|source| source == "podcast");
    let youtube_selected = sources.split(',').any(|source| source == "youtube") || podcast;
    let query = get("q").unwrap_or_default().trim().to_string();
    if query.encode_utf16().count() < 2 || (!spotify_selected && !youtube_selected) {
        return json_response(
            StatusCode::OK,
            json!({"source":"mixed","query":query,"results":[]}),
            false,
        );
    }
    if query.encode_utf16().count() > 200 {
        return json_response(
            StatusCode::OK,
            json!({
                "source":"mixed","query":query.chars().take(200).collect::<String>(),"results":[],
                "errors":["Arama sorgusu çok uzun (en fazla 200 karakter)."]
            }),
            false,
        );
    }
    let api_key = request
        .headers()
        .get("x-youtube-api-key")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .trim()
        .to_string();
    let spotify_offset = get("spotifyOffset")
        .and_then(|value| js_parse_int(&value))
        .filter(|value| *value > 0)
        .unwrap_or(0) as u64;
    let youtube_token = get("youtubePageToken")
        .unwrap_or_default()
        .trim()
        .to_string();
    let paginated = has("spotifyOffset") || has("youtubePageToken");
    let spotify_call = async {
        if spotify_selected && (!paginated || has("spotifyOffset")) {
            match crate::spotify_api::search_spotify_tracks(spotify, &query, spotify_offset, 20)
                .await
            {
                Ok(page) => (page.tracks, page.next_offset, None),
                Err(error) => (
                    Vec::new(),
                    None,
                    Some(format!(
                        "Spotify araması başarısız: {}",
                        slice_text(&error.message, 200)
                    )),
                ),
            }
        } else {
            (Vec::new(), None, None)
        }
    };
    let youtube_call = fetch_youtube_search(&query, &youtube_token, &api_key, 20, podcast);
    let ((spotify_tracks, next_spotify, spotify_error), youtube) =
        tokio::join!(spotify_call, youtube_call);
    let mut results = Vec::new();
    let length = spotify_tracks.len().max(youtube.results.len());
    for index in 0..length {
        if let Some(track) = spotify_tracks.get(index) {
            results.push(track.clone());
        }
        if let Some(track) = youtube.results.get(index) {
            results.push(track.clone());
        }
    }
    let mut errors = Vec::new();
    if let Some(error) = spotify_error {
        errors.push(error);
    }
    if let Some(error) = youtube.error {
        errors.push(error);
    }
    let mut body = json!({"source":"mixed","query":query,"results":results});
    let record = body.as_object_mut().unwrap();
    if youtube.used_backup_key {
        record.insert("usedBackupKey".to_string(), json!(true));
    }
    if youtube.needs_youtube_key {
        record.insert("needsYoutubeKey".to_string(), json!(true));
    }
    if youtube.youtube_quota_exceeded {
        record.insert("youtubeQuotaExceeded".to_string(), json!(true));
    }
    if !errors.is_empty() {
        record.insert("errors".to_string(), json!(errors));
    }
    if let Some(offset) = next_spotify {
        record.insert("nextSpotifyOffset".to_string(), json!(offset));
    }
    if let Some(token) = youtube.next_page_token {
        record.insert("nextYoutubePageToken".to_string(), json!(token));
    }
    json_response(StatusCode::OK, body, false)
}

async fn youtube_link(request: Request<Incoming>) -> Response<ResponseBody> {
    let raw = request_query(&request)
        .into_iter()
        .find(|(key, _)| key == "url")
        .map(|(_, value)| value)
        .unwrap_or_default();
    let Some(video_id) = parse_youtube_video_id(&raw) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error":"Geçerli bir YouTube bağlantısı yapıştır."}),
            false,
        );
    };
    let api_key = request
        .headers()
        .get("x-youtube-api-key")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .trim()
        .to_string();
    let keyless_failure;
    match lookup_youtube_video(&video_id).await {
        Ok(Some(track)) => return json_response(StatusCode::OK, json!({"track":track}), false),
        Ok(None) if api_key.is_empty() => {
            return json_response(
                StatusCode::NOT_FOUND,
                json!({"error":"Bu YouTube videosu bulunamadı veya erişilemiyor."}),
                false,
            );
        }
        Ok(None) => keyless_failure = "anahtarsız yol videoyu bulamadı".to_string(),
        Err(error) => {
            if api_key.is_empty() {
                return json_response(
                    StatusCode::BAD_GATEWAY,
                    json!({"error":format!("YouTube bağlantısı okunamadı. {}", slice_text(&error.message, 180))}),
                    false,
                );
            }
            keyless_failure = error.message;
        }
    }
    match lookup_youtube_video_with_key(&video_id, &api_key).await {
        Ok(Some(track)) => json_response(
            StatusCode::OK,
            json!({"track":track,"usedBackupKey":true}),
            false,
        ),
        Ok(None) => json_response(
            StatusCode::NOT_FOUND,
            json!({"error":"Bu YouTube videosu bulunamadı veya erişilemiyor.","usedBackupKey":true}),
            false,
        ),
        Err(error) => json_response(
            StatusCode::BAD_GATEWAY,
            json!({
                "error":format!("Anahtarsız yol başarısız ({}); yedek anahtar da başarısız ({}).", slice_text(&keyless_failure, 120), slice_text(&error.message, 160)),
                "usedBackupKey":true
            }),
            false,
        ),
    }
}

async fn youtube_trending(request: Request<Incoming>) -> Response<ResponseBody> {
    let music = request
        .uri()
        .query()
        .unwrap_or_default()
        .split('&')
        .any(|part| part == "kind=music");
    let api_key = request
        .headers()
        .get("x-youtube-api-key")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .trim()
        .to_string();
    let result = if api_key.is_empty() {
        trending_youtube(music).await
    } else {
        trending_youtube_with_key(&api_key, music).await
    };
    match result {
        Ok(tracks) => json_response(StatusCode::OK, json!({"results":tracks}), false),
        Err(error) => json_response(
            StatusCode::BAD_GATEWAY,
            json!({"results":[],"error":slice_text(&error.message, 160)}),
            false,
        ),
    }
}

fn extract_youtube_playlist_id(value: &str) -> Option<String> {
    let text = value.trim();
    let candidate = Regex::new(r"[?&]list=([A-Za-z0-9_-]+)")
        .ok()?
        .captures(text)
        .and_then(|captures| captures.get(1).map(|match_| match_.as_str().to_string()))
        .unwrap_or_else(|| text.to_string());
    Regex::new(r"^(?:PL|RD|OL|UU|LL|FL)[A-Za-z0-9_-]{8,}$")
        .ok()?
        .is_match(&candidate)
        .then_some(candidate)
}

fn map_youtube_playlist_tracks(
    tracks: &[Value],
    playlist_cover: &str,
    podcast: bool,
) -> Vec<Value> {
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
        let album = track.get("album").and_then(Value::as_str).filter(|value| !value.is_empty()).unwrap_or("YouTube");
        let duration = track.get("duration").and_then(Value::as_f64).unwrap_or(0.0).round();
        let cover = track.get("cover").and_then(Value::as_str).filter(|value| !value.is_empty()).unwrap_or(fallback);
        let url = track.get("url").and_then(Value::as_str).filter(|value| !value.is_empty()).map(str::to_string)
            .unwrap_or_else(|| format!("https://www.youtube.com/watch?v={id}"));
        let mut mapped = json!({
            "id":format!("youtube-{id}"),"source":"youtube","youtubeId":id,"youtubeUrl":url,
            "title":title,"artist":artist,"album":album,"duration":crate::settings_api::js_number(duration),"cover":cover
        });
        if podcast { mapped.as_object_mut().unwrap().insert("podcast".to_string(), json!(true)); }
        Some(mapped)
    }).collect()
}

fn parse_youtube_playlist_output(stdout: &str) -> RemoteResult<Value> {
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
                "Liste okunamadı: python veya yt-dlp çalıştırılamadı.",
            ))
        }
    };
    if !parsed.is_object() {
        return Err(RemoteError::new(
            "Liste okunamadı: python veya yt-dlp çalıştırılamadı.",
        ));
    }
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let detail = parsed
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| slice_text(value, 200))
            .unwrap_or_else(|| "YouTube playlist okunamadı.".to_string());
        return Err(RemoteError::new(format!("Liste okunamadı: {detail}")));
    }
    let name = parsed
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("YouTube playlist");
    let cover = parsed
        .get("cover")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let tracks = as_array(parsed.get("tracks").unwrap_or(&Value::Null))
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

/// Every interpreter a playlist script may run under, in priority order.
///
/// The documented prerequisite is `python3`; packaged tools ship a `python`
/// wrapper; `TURKIFY_PYTHON` overrides both. The first one that spawns wins.
pub(crate) fn python_candidates() -> Vec<String> {
    if let Ok(command) = env::var("TURKIFY_PYTHON") {
        let command = command.trim().to_string();
        if !command.is_empty() {
            return vec![command];
        }
    }
    let mut candidates = Vec::new();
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
    candidates
}

fn script_path(root: &Path, name: &str) -> PathBuf {
    env::var("TURKIFY_SCRIPTS_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("app").join("scripts"))
        .join(name)
}

async fn kill_playlist_child(child: &mut tokio::process::Child) {
    if let Some(id) = child.id() {
        #[cfg(windows)]
        let _ = std::process::Command::new("taskkill.exe")
            .args(["/pid", &id.to_string(), "/T", "/F"])
            .spawn();
        #[cfg(not(windows))]
        let _ = child.kill().await;
    }
}

async fn run_playlist_script(root: &Path, script: &str, id: &str) -> RemoteResult<String> {
    let mut child = None;
    for python in python_candidates() {
        let mut command = tokio::process::Command::new(python);
        command
            .arg(script_path(root, script))
            .arg(id)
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
            // A missing `python` is normal on Linux; try the next name.
            Err(_) => continue,
        }
    }
    let Some(child) = child else {
        return Err(RemoteError::new(
            "Liste okunamadı: python veya yt-dlp çalıştırılamadı.",
        ));
    };
    let mut child = child;
    let mut stdout = child.stdout.take().expect("stdout piped");
    let mut stderr = child.stderr.take().expect("stderr piped");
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
            let read = tokio::io::AsyncReadExt::read(&mut stdout, &mut buffer).await;
            match read {
                Ok(0) => break,
                Ok(count) => {
                    output.extend_from_slice(&buffer[..count]);
                    if output.len() > 20_000_000 {
                        too_large = true;
                        kill_playlist_child(&mut child).await;
                        break;
                    }
                }
                Err(_) => {
                    return Err(RemoteError::new(
                        "Liste okunamadı: python veya yt-dlp çalıştırılamadı.",
                    ));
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
                kill_playlist_child(&mut child).await;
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
            "Liste okunamadı: python veya yt-dlp çalıştırılamadı.",
        ));
    }
    Ok(text)
}

async fn youtube_playlist(request: Request<Incoming>, root: &Path) -> Response<ResponseBody> {
    let bytes = match http_body_util::Limited::new(request.into_body(), 1024 * 1024)
        .collect()
        .await
    {
        Ok(bytes) => bytes.to_bytes(),
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Geçerli bir YouTube playlist bağlantısı yapıştır."}),
                false,
            )
        }
    };
    let body: Value = match serde_json::from_slice(&bytes) {
        Ok(body) => body,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({"error":"Geçerli bir YouTube playlist bağlantısı yapıştır."}),
                false,
            )
        }
    };
    let Some(id) = body
        .get("url")
        .and_then(Value::as_str)
        .and_then(extract_youtube_playlist_id)
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({"error":"Geçerli bir YouTube playlist bağlantısı yapıştır."}),
            false,
        );
    };
    let podcast = body.get("podcast").and_then(Value::as_bool) == Some(true);
    match run_playlist_script(root, "youtube-playlist.py", &id).await {
        Ok(stdout) => match parse_youtube_playlist_output(&stdout) {
            Ok(fetched) => {
                let name = fetched
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("YouTube playlist");
                let cover = fetched
                    .get("cover")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let raw_tracks = as_array(fetched.get("tracks").unwrap_or(&Value::Null));
                let tracks = map_youtube_playlist_tracks(raw_tracks, cover, podcast);
                let skipped = raw_tracks.len() - tracks.len();
                let mut ordered = Map::new();
                ordered.insert("id".to_string(), json!(id));
                ordered.insert("name".to_string(), json!(name));
                if !cover.is_empty() {
                    ordered.insert("cover".to_string(), json!(cover));
                }
                ordered.insert("tracks".to_string(), json!(tracks));
                ordered.insert("skipped".to_string(), json!(skipped));
                json_response(StatusCode::OK, Value::Object(ordered), false)
            }
            Err(error) => youtube_playlist_error(error),
        },
        Err(error) => youtube_playlist_error(error),
    }
}

fn youtube_playlist_error(error: RemoteError) -> Response<ResponseBody> {
    let message = error.message;
    let temporary = Regex::new(r"(?i)geçici|gecici|timeout|zaman aşımı|zaman asimi|429|too many requests|503|rate limit|econnreset|etimedout|unavailable").unwrap().is_match(&message);
    if temporary {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"error":"YouTube şu anda yanıt vermiyor. Biraz sonra tekrar dene."}),
            false,
        );
    }
    if Regex::new(r"(?i)bulunamad[ıi]|not found|404|gizli|private")
        .unwrap()
        .is_match(&message)
    {
        return json_response(
            StatusCode::NOT_FOUND,
            json!({"error":"Liste bulunamadı ya da gizli. Herkese açık olduğundan emin ol."}),
            false,
        );
    }
    json_response(StatusCode::BAD_GATEWAY, json!({"error":message}), false)
}

fn describe_key_error(status: u16, body: &str) -> String {
    let parsed = serde_json::from_str::<Value>(body).unwrap_or(Value::Null);
    let reason = parsed
        .get("error")
        .and_then(|error| error.get("errors"))
        .and_then(|errors| errors.get(0))
        .and_then(|entry| entry.get("reason"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let api_message = parsed
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    if reason == "accessNotConfigured" || api_message.contains("has not been used in project") {
        return "Anahtar geçerli ama bu projede YouTube Data API v3 açık değil. Google Cloud → APIs & Services → Library → YouTube Data API v3 → Enable adımını yapın.".to_string();
    }
    if reason == "quotaExceeded" || reason == "dailyLimitExceeded" {
        return "Bu anahtarın günlük kotası dolmuş. Kota Pasifik saatiyle gece yarısı sıfırlanır."
            .to_string();
    }
    if reason == "ipRefererBlocked" || reason == "forbidden" {
        return "Anahtara kısıtlama konmuş ve bu sunucudan çağrıyı kabul etmiyor. Google Cloud'da anahtarın Application restrictions ayarını None yapın.".to_string();
    }
    if reason == "keyInvalid" || status == 400 {
        return "Anahtar geçersiz. Google Cloud → Credentials sayfasından yeniden kopyalayın."
            .to_string();
    }
    format!(
        "YouTube anahtarı reddedildi ({status}). {}",
        slice_text(api_message, 200)
    )
    .trim()
    .to_string()
}

async fn youtube_verify(request: Request<Incoming>) -> Response<ResponseBody> {
    let bytes = match http_body_util::Limited::new(request.into_body(), 1024 * 1024)
        .collect()
        .await
    {
        Ok(bytes) => bytes.to_bytes(),
        Err(_) => Bytes::new(),
    };
    let api_key = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|body| {
            body.get("apiKey")
                .and_then(Value::as_str)
                .map(|value| value.trim().to_string())
        })
        .unwrap_or_default();
    let mut events = Vec::new();
    if api_key.is_empty() {
        events.push(json!({"step":"key","status":"fail","message":"API anahtarı boş olamaz."}));
    } else {
        events.push(json!({"step":"key","status":"running"}));
        let response = data_get(
            "videos",
            &[
                ("part", "id".to_string()),
                ("id", "dQw4w9WgXcQ".to_string()),
                ("key", api_key),
            ],
            10,
        )
        .await;
        match response {
            Ok(response) if response.status().is_success() => {
                events.push(json!({"step":"key","status":"ok"}))
            }
            Ok(response) => {
                let status = response.status().as_u16();
                let text = response.text().await.unwrap_or_default();
                events.push(json!({"step":"key","status":"fail","message":describe_key_error(status, &text)}));
            }
            Err(error) => {
                events.push(json!({"step":"key","status":"fail","message":error.message}))
            }
        }
    }
    let body = events
        .iter()
        .map(|event| format!("{}\n", serde_json::to_string(event).unwrap()))
        .collect::<String>();
    let mut response = Response::new(full_body(Bytes::from(body)));
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
    );
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    response
        .headers_mut()
        .insert("x-accel-buffering", http::HeaderValue::from_static("no"));
    response
}

pub async fn handle_youtube_request(
    request: Request<Incoming>,
    state: &YoutubeState,
    spotify: &crate::spotify_api::SpotifyState,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    let method = request.method().clone();
    let path = request.uri().path();
    match (method, path) {
        (Method::GET, "/api/search") => Some(mixed_search(request, spotify).await),
        (Method::GET, "/api/suggest") => {
            let query = request_query(&request)
                .into_iter()
                .find(|(key, _)| key == "q")
                .map(|(_, value)| value)
                .unwrap_or_default()
                .trim()
                .to_string();
            if query.encode_utf16().count() < 2 || query.encode_utf16().count() > 200 {
                return Some(json_response(
                    StatusCode::OK,
                    json!({"suggestions":[]}),
                    false,
                ));
            }
            Some(json_response(
                StatusCode::OK,
                json!({"suggestions":suggest(state, &query).await}),
                false,
            ))
        }
        (Method::GET, "/api/youtube/link") => Some(youtube_link(request).await),
        (Method::GET, "/api/youtube/trending") => Some(youtube_trending(request).await),
        (Method::POST, "/api/youtube/playlist") => Some(youtube_playlist(request, root).await),
        (Method::POST, "/api/youtube/verify") => Some(youtube_verify(request).await),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str, file: &str) -> Value {
        let path = Path::new("../.release-test/faz5f-fixtures")
            .join(name)
            .join(file);
        let text = std::fs::read_to_string(path).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn recorded_youtube_search_matches_next() {
        let upstream = fixture("youtube-search-tarkan", "upstream-0.json");
        let payload: Value =
            serde_json::from_str(upstream.get("body").and_then(Value::as_str).unwrap()).unwrap();
        let actual = tracks_from_payload(&payload, false);
        let expected = fixture("youtube-search-tarkan", "result.json");
        assert_eq!(json!(actual), expected.get("tracks").cloned().unwrap());
    }

    #[test]
    fn recorded_youtube_trending_matches_next() {
        for name in ["youtube-trending-music", "youtube-trending-general"] {
            let expected = fixture(name, "result.json");
            let directory = Path::new("../.release-test/faz5f-fixtures").join(name);
            let mut actual = None;
            for entry in std::fs::read_dir(directory).unwrap() {
                let path = entry.unwrap().path();
                if path.file_name().and_then(|name| name.to_str()) == Some("result.json") {
                    continue;
                }
                let upstream: Value =
                    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
                let payload: Value =
                    serde_json::from_str(upstream.get("body").and_then(Value::as_str).unwrap())
                        .unwrap();
                let tracks = tracks_from_payload(&payload, false);
                if !tracks.is_empty() {
                    actual = Some(tracks);
                    break;
                }
            }
            assert_eq!(
                json!(actual.expect("trending fixture must have tracks")),
                expected
            );
        }
    }

    #[test]
    fn recorded_youtube_player_matches_next() {
        let upstream = fixture("youtube-lookup-cathedral", "upstream-0.json");
        let payload: Value =
            serde_json::from_str(upstream.get("body").and_then(Value::as_str).unwrap()).unwrap();
        let details = payload.get("videoDetails").unwrap();
        let actual = map_player_details("VHXsXcqwOCk", details).unwrap();
        assert_eq!(actual, fixture("youtube-lookup-cathedral", "result.json"));
    }

    #[test]
    fn youtube_link_forms_keep_the_eleven_character_id() {
        assert_eq!(
            parse_youtube_video_id("https://www.youtube.com/watch?v=VHXsXcqwOCk&pp=abc").as_deref(),
            Some("VHXsXcqwOCk")
        );
        assert_eq!(
            parse_youtube_video_id("https://youtu.be/dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            parse_youtube_video_id("https://www.youtube.com/embed/videoseries?list=abc"),
            None
        );
        assert_eq!(parse_youtube_video_id("Kalben"), None);
    }

    #[test]
    fn recorded_youtube_playlist_maps_to_next_rows() {
        let expected = fixture("youtube-playlist-valid-first", "result.json");
        let raw = json!({
            "ok":true,
            "name":expected.get("name").cloned().unwrap(),
            "cover":expected.get("cover").cloned().unwrap(),
            "tracks":expected.get("tracks").cloned().unwrap()
        });
        let parsed = parse_youtube_playlist_output(&serde_json::to_string(&raw).unwrap()).unwrap();
        let tracks = map_youtube_playlist_tracks(
            as_array(parsed.get("tracks").unwrap()),
            expected
                .get("cover")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            false,
        );
        assert_eq!(
            json!(tracks),
            fixture("youtube-playlist-valid-first", "route-result.json")
        );
    }

    #[test]
    fn playlist_id_and_key_error_contracts_are_preserved() {
        assert_eq!(
            extract_youtube_playlist_id(
                "https://www.youtube.com/playlist?list=PL-gEXIkdzbSdC0NP45p7mwsB7jlrK-kah"
            )
            .as_deref(),
            Some("PL-gEXIkdzbSdC0NP45p7mwsB7jlrK-kah")
        );
        assert_eq!(extract_youtube_playlist_id("bad"), None);
        assert_eq!(
            describe_key_error(
                400,
                r#"{"error":{"errors":[{"reason":"keyInvalid"}],"message":"bad"}}"#
            ),
            "Anahtar geçersiz. Google Cloud → Credentials sayfasından yeniden kopyalayın."
        );
        assert_eq!(
            describe_key_error(
                403,
                r#"{"error":{"errors":[{"reason":"quotaExceeded"}],"message":"quota"}}"#
            ),
            "Bu anahtarın günlük kotası dolmuş. Kota Pasifik saatiyle gece yarısı sıfırlanır."
        );
    }

    #[test]
    fn suggest_decoder_accepts_windows_1254() {
        assert_eq!(decode_suggest(&[0x73, 0x61, 0x6e, 0x61]), "sana");
        assert_eq!(
            decode_suggest(&[0x54, 0xFC, 0x72, 0x6B, 0xE7, 0x65]),
            "Türkçe"
        );
    }

    #[test]
    fn playlist_script_path_uses_the_install_root() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let base = env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("script-path-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let install = base.join("install");
        std::fs::create_dir_all(install.join("app").join("scripts")).unwrap();
        let previous = env::var_os("TURKIFY_SCRIPTS_DIR");
        env::remove_var("TURKIFY_SCRIPTS_DIR");
        assert_eq!(
            script_path(&install, "youtube-playlist.py"),
            install
                .join("app")
                .join("scripts")
                .join("youtube-playlist.py")
        );
        match previous {
            Some(value) => env::set_var("TURKIFY_SCRIPTS_DIR", value),
            None => env::remove_var("TURKIFY_SCRIPTS_DIR"),
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
