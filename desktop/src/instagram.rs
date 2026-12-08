use std::sync::Arc;

use serde_json::{json, Value};
use tauri::AppHandle;
use url::Url;

use crate::download_coordinator::DownloadCoordinator;
use crate::process_api::{run_command, ChildPurpose};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InstagramLink {
    pub shortcode: String,
    pub canonical_url: String,
    pub kind: &'static str,
}

const SHORTCODE_MIN: usize = 5;
const SHORTCODE_MAX: usize = 64;

fn valid_shortcode(value: &str) -> bool {
    let len = value.chars().count();
    (SHORTCODE_MIN..=SHORTCODE_MAX).contains(&len)
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn canonical(kind: &'static str, shortcode: &str) -> String {
    format!("https://www.instagram.com/{kind}/{shortcode}/")
}

fn allowed_page_host(host: &str) -> bool {
    matches!(
        host,
        "instagram.com" | "www.instagram.com" | "m.instagram.com" | "instagr.am" | "www.instagr.am"
    )
}

fn parse_with_host(raw: &str) -> Option<(String, Vec<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2_048 {
        return None;
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let url = Url::parse(&candidate).ok()?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if let Some(port) = url.port() {
        if port != 80 && port != 443 {
            return None;
        }
    }
    let host = url.host_str()?.to_ascii_lowercase();
    if !allowed_page_host(&host) {
        return None;
    }
    let parts: Vec<String> = url
        .path_segments()?
        .filter(|part| !part.is_empty())
        .map(|part| part.to_string())
        .collect();
    Some((host, parts))
}

pub fn parse_instagram_url(raw: &str) -> Option<InstagramLink> {
    let (host, parts) = parse_with_host(raw)?;
    let first = parts.first()?.as_str();
    let second = parts.get(1).map(String::as_str).unwrap_or_default();
    let third = parts.get(2).map(String::as_str).unwrap_or_default();

    let (kind, shortcode) = if host == "instagr.am" || host == "www.instagr.am" {
        if first != "p" || !valid_shortcode(second) {
            return None;
        }
        ("p", second)
    } else if first == "reel" || first == "reels" {
        if !valid_shortcode(second) {
            return None;
        }
        ("reel", second)
    } else if first == "p" {
        if !valid_shortcode(second) {
            return None;
        }
        ("p", second)
    } else if first == "tv" {
        if !valid_shortcode(second) {
            return None;
        }
        ("tv", second)
    } else if first == "share" {
        let candidate = if second == "reel" { third } else { second };
        if !valid_shortcode(candidate) {
            return None;
        }
        ("p", candidate)
    } else {
        return None;
    };

    Some(InstagramLink {
        shortcode: shortcode.to_string(),
        canonical_url: canonical(kind, shortcode),
        kind,
    })
}

pub fn is_private_or_local_host(hostname: &str) -> bool {
    let host = hostname
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host.is_empty() || host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    let Ok(ip) = host.parse::<std::net::IpAddr>() else {
        return false;
    };
    match ip {
        std::net::IpAddr::V4(value) => {
            let octets = value.octets();
            value.is_private()
                || value.is_loopback()
                || value.is_link_local()
                || value.is_unspecified()
                || value.is_broadcast()
                || (octets[0] == 100 && (64..=127).contains(&octets[1]))
        }
        std::net::IpAddr::V6(value) => {
            value.is_loopback()
                || value.is_unique_local()
                || value.is_unicast_link_local()
                || value.is_unspecified()
        }
    }
}

fn allowed_media_host(host: &str) -> bool {
    const SUFFIXES: &[&str] = &[
        "cdninstagram.com",
        "fbcdn.net",
        "instagram.com",
        "facebook.com",
        "fb.com",
    ];
    let host = host.to_ascii_lowercase();
    if host.is_empty() || is_private_or_local_host(&host) {
        return false;
    }
    SUFFIXES
        .iter()
        .any(|base| host == *base || host.ends_with(&format!(".{base}")))
}

pub fn is_allowed_media_url(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if let Some(port) = url.port() {
        if port != 443 {
            return false;
        }
    }
    url.host_str().map(allowed_media_host).unwrap_or(false)
}

fn text(value: Option<&Value>, max: usize) -> String {
    value
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .chars()
        .take(max)
        .collect()
}

pub async fn lookup_track(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    raw_url: &str,
) -> Result<Value, String> {
    let link =
        parse_instagram_url(raw_url).ok_or_else(|| "Geçersiz Instagram bağlantısı.".to_string())?;
    let args: Vec<String> = [
        "-m",
        "yt_dlp",
        "--dump-single-json",
        "--no-playlist",
        "--no-warnings",
        "--socket-timeout",
        "15",
        "--",
        &link.canonical_url,
    ]
    .iter()
    .map(|value| value.to_string())
    .collect();

    let mut last_error = "Instagram içeriği okunamadı.".to_string();
    for python in crate::youtube_api::python_candidates() {
        let result = run_command(
            app,
            coordinator,
            &python,
            &args,
            30_000,
            ChildPurpose::Download,
        )
        .await;
        if result.aborted {
            return Err("İstek iptal edildi.".to_string());
        }
        if result.timed_out {
            return Err("Instagram bağlantısı zaman aşımına uğradı.".to_string());
        }
        if result.code == Some(0) && !result.stdout.trim().is_empty() {
            let info: Value = serde_json::from_str(&result.stdout)
                .map_err(|_| "Instagram yanıtı okunamadı.".to_string())?;
            let title = {
                let value = text(info.get("track"), 300);
                if value.is_empty() {
                    let fallback = text(info.get("title"), 300);
                    if fallback.is_empty() {
                        format!("Instagram {}", link.shortcode)
                    } else {
                        fallback
                    }
                } else {
                    value
                }
            };
            let artist = [
                text(info.get("artist"), 300),
                text(info.get("creator"), 300),
                text(info.get("uploader"), 300),
                text(info.get("channel"), 300),
            ]
            .into_iter()
            .find(|value| !value.is_empty())
            .unwrap_or_else(|| "Instagram".to_string());
            let duration = info
                .get("duration")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value > 0.0)
                .map(|value| value.round() as u64)
                .unwrap_or(0);
            let thumbnail = text(info.get("thumbnail"), 2_048);
            let cover = if is_allowed_media_url(&thumbnail) {
                thumbnail
            } else {
                "/covers/demo-01.svg".to_string()
            };
            return Ok(json!({
                "id": format!("instagram-{}", link.shortcode),
                "title": title,
                "artist": artist,
                "album": "Instagram",
                "duration": duration,
                "cover": cover,
                "source": "instagram",
                "shortcode": link.shortcode,
                "externalUrl": link.canonical_url,
            }));
        }
        if result.code.is_some() {
            let detail = format!("{}\n{}", result.stdout, result.stderr);
            let missing = [
                "private",
                "login",
                "sign in",
                "not available",
                "unavailable",
                "404",
                "forbidden",
            ]
            .iter()
            .any(|needle| detail.to_ascii_lowercase().contains(needle));
            last_error = if missing {
                "Bu Instagram içeriği gizli, silinmiş veya giriş istiyor.".to_string()
            } else {
                "Instagram içeriği okunamadı.".to_string()
            };
            break;
        }
        last_error = "python veya yt-dlp çalıştırılamadı.".to_string();
    }
    Err(last_error)
}

pub async fn fetch_cover(raw_url: &str) -> Result<(Vec<u8>, String), String> {
    if !is_allowed_media_url(raw_url) {
        return Err("Geçersiz kapak adresi.".to_string());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|_| "Kapak alınamadı.".to_string())?;
    let mut next = raw_url.to_string();
    for _ in 0..=3 {
        if !is_allowed_media_url(&next) {
            return Err("Geçersiz kapak adresi.".to_string());
        }
        let response = client
            .get(&next)
            .send()
            .await
            .map_err(|_| "Kapak alınamadı.".to_string())?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| "Kapak alınamadı.".to_string())?;
            next = Url::parse(&next)
                .and_then(|base| base.join(location))
                .map_err(|_| "Kapak alınamadı.".to_string())?
                .to_string();
            continue;
        }
        if !response.status().is_success() {
            return Err("Kapak alınamadı.".to_string());
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_string();
        if !content_type.to_ascii_lowercase().starts_with("image/") {
            return Err("Kapak alınamadı.".to_string());
        }
        if response.content_length().unwrap_or(0) > 5 * 1024 * 1024 {
            return Err("Kapak çok büyük.".to_string());
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| "Kapak alınamadı.".to_string())?;
        if bytes.is_empty() || bytes.len() > 5 * 1024 * 1024 {
            return Err("Kapak çok büyük.".to_string());
        }
        return Ok((bytes.to_vec(), content_type));
    }
    Err("Kapak alınamadı.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instagram_url_forms_are_strict_and_canonical() {
        let cases = [
            (
                "https://www.instagram.com/reel/ABCDE12345/?igsh=x",
                "ABCDE12345",
                "https://www.instagram.com/reel/ABCDE12345/",
            ),
            (
                "https://www.instagram.com/reels/ABCDE12345/",
                "ABCDE12345",
                "https://www.instagram.com/reel/ABCDE12345/",
            ),
            (
                "https://instagram.com/p/ABCDE12345/?utm_source=x",
                "ABCDE12345",
                "https://www.instagram.com/p/ABCDE12345/",
            ),
            (
                "https://m.instagram.com/tv/ABCDE12345/",
                "ABCDE12345",
                "https://www.instagram.com/tv/ABCDE12345/",
            ),
            (
                "https://www.instagram.com/share/ABCDE12345",
                "ABCDE12345",
                "https://www.instagram.com/p/ABCDE12345/",
            ),
            (
                "https://www.instagram.com/share/reel/ABCDE12345",
                "ABCDE12345",
                "https://www.instagram.com/p/ABCDE12345/",
            ),
            (
                "https://instagr.am/p/ABCDE12345",
                "ABCDE12345",
                "https://www.instagram.com/p/ABCDE12345/",
            ),
        ];
        for (raw, shortcode, canonical_url) in cases {
            let parsed = parse_instagram_url(raw).unwrap();
            assert_eq!(parsed.shortcode, shortcode);
            assert_eq!(parsed.canonical_url, canonical_url);
        }
    }

    #[test]
    fn instagram_url_rejects_ssrf_and_bad_shortcodes() {
        for raw in [
            "https://evil.example/reel/ABCDE12345/",
            "https://instagram.com.evil.example/p/ABCDE12345/",
            "https://www.instagram.com@evil.example/p/ABCDE12345/",
            "http://127.0.0.1/reel/ABCDE12345/",
            "http://localhost/p/ABCDE12345/",
            "https://www.instagram.com:444/p/ABCDE12345/",
            "https://www.instagram.com/p/shor/",
            "not a url",
        ] {
            assert!(parse_instagram_url(raw).is_none(), "{raw}");
        }
    }

    #[test]
    fn instagram_media_urls_stay_on_https_cdn_hosts() {
        assert!(is_allowed_media_url(
            "https://scontent.cdninstagram.com/v/image.jpg"
        ));
        assert!(is_allowed_media_url(
            "https://scontent.xx.fbcdn.net/video.mp4"
        ));
        assert!(!is_allowed_media_url(
            "http://scontent.cdninstagram.com/v/image.jpg"
        ));
        assert!(!is_allowed_media_url(
            "https://fbcdn.net.evil.example/video.mp4"
        ));
        assert!(!is_allowed_media_url("https://127.0.0.1/video.mp4"));
        assert!(is_private_or_local_host("10.0.0.2"));
        assert!(is_private_or_local_host("192.168.1.1"));
        assert!(!is_private_or_local_host("8.8.8.8"));
    }
}
