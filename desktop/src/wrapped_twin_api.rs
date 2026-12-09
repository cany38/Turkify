use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use hyper::body::Incoming;
use hyper::{Request, Response, StatusCode};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::{json, Value};

use crate::download_api::{error, host_only_rejection, read_json_body, response};
use crate::media::ResponseBody;
use crate::spotify_api::{artist_city_stats, SpotifyState};
use crate::wrapped_twin::{
    better_candidate, choose_city, choose_gift, listeners_from, normalize, peak_window,
    select_artists, shared_artists, ArtistInput, CandidateScore, CityArtistStats, CityItem,
};

const USER_AGENT: &str = "Turkify/1.6.5 (https://github.com/cany38/Turkify)";
const MUSIC_BRAINZ_WAIT: Duration = Duration::from_millis(1100);

pub async fn handle_audio_twin(
    request: Request<Incoming>,
    spotify: &Arc<SpotifyState>,
) -> Response<ResponseBody> {
    if let Some(rejection) = host_only_rejection(&request) {
        return rejection;
    }
    let body = match read_json_body(request.into_body()).await {
        Ok(body) => body,
        Err(rejection) => return rejection,
    };
    let Some((year, artists, owned, user_peak_hour)) = parse_input(&body) else {
        return error(StatusCode::BAD_REQUEST, "Geçersiz Audio Twin isteği.");
    };
    let client = match reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
    {
        Ok(client) => client,
        Err(_) => return response(StatusCode::OK, json!({"available":false})),
    };
    let selected = select_artists(&artists);
    let mut resolved = Vec::new();
    for (index, artist) in selected.iter().enumerate() {
        if index > 0 {
            tokio::time::sleep(MUSIC_BRAINZ_WAIT).await;
        }
        if let Some(mbid) = music_brainz_id(&client, &artist.name).await {
            resolved.push((artist.clone(), mbid));
        }
    }
    if resolved.is_empty() {
        return response(StatusCode::OK, json!({"available":false}));
    }

    let mut candidates: HashMap<String, Candidate> = HashMap::new();
    for (index, (_, mbid)) in resolved.iter().enumerate() {
        let mut payload = listen_brainz(
            &client,
            &format!("stats/artist/{mbid}/listeners?range=year"),
        )
        .await;
        if listeners_from(&payload).is_empty() {
            payload = listen_brainz(
                &client,
                &format!("stats/artist/{mbid}/listeners?range=all_time"),
            )
            .await;
        }
        for listener in listeners_from(&payload) {
            let key = listener.user_name.to_lowercase();
            let entry = candidates.entry(key).or_insert_with(|| Candidate {
                user_name: listener.user_name.clone(),
                direct_matches: 0,
                listen_count: 0,
            });
            entry.direct_matches += 1;
            entry.listen_count = entry.listen_count.max(listener.listen_count);
        }
        let _ = index;
    }
    let mut candidates = candidates.into_values().collect::<Vec<_>>();
    candidates.sort_by(|left, right| {
        right
            .direct_matches
            .cmp(&left.direct_matches)
            .then(left.listen_count.cmp(&right.listen_count))
    });
    let direct = candidates
        .iter()
        .filter(|candidate| candidate.direct_matches >= 2)
        .cloned()
        .collect::<Vec<_>>();
    let pool = if direct.is_empty() { candidates } else { direct };
    let mut best: Option<(CandidateScore, String)> = None;
    for candidate in pool.into_iter().take(8) {
        let user = utf8_percent_encode(&candidate.user_name, NON_ALPHANUMERIC);
        let payload = listen_brainz(
            &client,
            &format!("stats/user/{user}/artists?range=year&count=50"),
        )
        .await;
        let shared = shared_artists(&artists, &payload);
        if shared.is_empty() {
            continue;
        }
        let score = CandidateScore {
            shared,
            direct_matches: candidate.direct_matches,
            listen_count: candidate.listen_count,
        };
        if best
            .as_ref()
            .is_none_or(|(current, _)| better_candidate(&score, current))
        {
            best = Some((score, candidate.user_name));
        }
    }
    let Some((best, user_name)) = best else {
        return response(StatusCode::OK, json!({"available":false}));
    };
    let shared = best.shared.clone();
    let user = utf8_percent_encode(&user_name, NON_ALPHANUMERIC);
    let daily = listen_brainz(
        &client,
        &format!("stats/user/{user}/daily-activity?range=year"),
    )
    .await;
    let peak = peak_window(&daily);
    let recordings = listen_brainz(
        &client,
        &format!("stats/user/{user}/recordings?range=year&count=25"),
    )
    .await;
    let gift = choose_gift(&recordings, &owned);

    let mut city_artists = Vec::new();
    for artist in &shared {
        if let Ok(Some(stats)) = artist_city_stats(spotify, artist).await {
            if let Some(stats) = city_stats(&stats) {
                city_artists.push(stats);
            }
        }
    }
    let city = choose_city(&city_artists);
    response(
        StatusCode::OK,
        json!({
            "available": true,
            "year": year,
            "sharedArtists": shared,
            "city": city.map(|city| json!({
                "city": city.city,
                "country": city.country,
                "region": city.region,
                "artistCount": city.artist_count,
            })),
            "peakHours": peak.map(|peak| json!({"start":peak.start_hour,"end":peak.end_hour})),
            "userPeakHour": user_peak_hour,
            "gift": gift.map(|gift| json!({
                "trackName": gift.track_name,
                "artistName": gift.artist_name,
                "releaseName": gift.release_name,
                "caaReleaseMbid": gift.caa_release_mbid,
            })),
        }),
    )
}

#[derive(Clone)]
struct Candidate {
    user_name: String,
    direct_matches: usize,
    listen_count: u64,
}

fn number(value: Option<&Value>) -> Option<u64> {
    let value = value?;
    if let Some(number) = value.as_u64() {
        return Some(number);
    }
    value
        .as_f64()
        .filter(|number| number.is_finite() && *number >= 0.0 && *number <= 1_000_000_000_000.0)
        .map(|number| number.round() as u64)
}

fn parse_input(
    body: &Value,
) -> Option<(u64, Vec<ArtistInput>, HashSet<String>, Option<u8>)> {
    let year = number(body.get("year"))?;
    if !(2000..=2100).contains(&year) {
        return None;
    }
    let records = body.get("topArtists")?.as_array()?;
    if records.is_empty() || records.len() > 15 {
        return None;
    }
    let mut artists = Vec::new();
    for record in records {
        let name = record.get("name")?.as_str()?.trim();
        if name.is_empty() || name.chars().count() > 160 {
            return None;
        }
        artists.push(ArtistInput {
            name: name.to_string(),
            play_count: number(record.get("playCount")).unwrap_or(0),
            total_seconds: number(record.get("totalSeconds")).unwrap_or(0),
        });
    }
    let mut owned = HashSet::new();
    for key in body
        .get("ownedTrackKeys")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .take(5000)
    {
        let Some(key) = key.as_str().map(str::trim).filter(|key| !key.is_empty()) else {
            continue;
        };
        if key.chars().count() > 400 {
            continue;
        }
        owned.insert(key.to_string());
        owned.insert(normalize(key));
    }
    let user_peak_hour = body
        .get("userPeakHour")
        .and_then(|value| number(Some(value)))
        .filter(|hour| *hour < 24)
        .map(|hour| hour as u8);
    Some((year, artists, owned, user_peak_hour))
}

async fn get_json(client: &reqwest::Client, url: &str) -> Option<(u16, Value)> {
    let parsed = url::Url::parse(url).ok()?;
    let allowed = parsed.scheme() == "https"
        && matches!(
            parsed.host_str()?,
            "musicbrainz.org" | "api.listenbrainz.org"
        );
    if !allowed {
        return None;
    }
    let reply = client.get(parsed).send().await.ok()?;
    let status = reply.status().as_u16();
    if status == 204 {
        return Some((status, Value::Null));
    }
    let text = reply.text().await.ok()?;
    Some((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
}

async fn listen_brainz(client: &reqwest::Client, path: &str) -> Value {
    get_json(client, &format!("https://api.listenbrainz.org/1/{path}"))
        .await
        .map(|(_, value)| value)
        .unwrap_or(Value::Null)
}

async fn music_brainz_id(client: &reqwest::Client, artist: &str) -> Option<String> {
    let wanted = normalize(artist);
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(MUSIC_BRAINZ_WAIT).await;
        }
        let url = url::Url::parse_with_params(
            "https://musicbrainz.org/ws/2/artist/",
            &[
                ("query", format!("artist:\"{artist}\"")),
                ("fmt", "json".to_string()),
                ("limit", "3".to_string()),
            ],
        )
        .ok()?;
        let (status, payload) = get_json(client, url.as_str()).await?;
        if status == 503 && attempt == 0 {
            continue;
        }
        if status != 200 {
            return None;
        }
        return payload
            .get("artists")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[])
            .iter()
            .find(|entry| {
                entry
                    .get("name")
                    .and_then(Value::as_str)
                    .map(normalize)
                    .is_some_and(|name| name == wanted)
            })
            .and_then(|entry| entry.get("id"))
            .and_then(Value::as_str)
            .filter(|id| id.len() == 36)
            .map(str::to_string);
    }
    None
}

fn city_stats(stats: &Value) -> Option<CityArtistStats> {
    let monthly_listeners = number(stats.get("monthlyListeners"))?;
    let cities = stats
        .get("topCities")
        .and_then(|top| top.get("items"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|entry| {
            Some(CityItem {
                city: entry.get("city")?.as_str()?.to_string(),
                country: entry.get("country")?.as_str()?.to_string(),
                region: entry
                    .get("region")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                listeners: number(entry.get("numberOfListeners")).unwrap_or(0),
            })
        })
        .collect::<Vec<_>>();
    Some(CityArtistStats {
        monthly_listeners,
        cities,
    })
}
