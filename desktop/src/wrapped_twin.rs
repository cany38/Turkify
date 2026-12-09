use std::collections::{HashMap, HashSet};

use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Debug)]
pub struct ArtistInput {
    pub name: String,
    pub play_count: u64,
    pub total_seconds: u64,
}

#[derive(Clone, Debug)]
pub struct Listener {
    pub user_name: String,
    pub listen_count: u64,
}

#[derive(Clone, Debug)]
pub struct CandidateScore {
    pub shared: Vec<String>,
    pub direct_matches: usize,
    pub listen_count: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeakWindow {
    pub start_hour: u8,
    pub end_hour: u8,
}

#[derive(Clone, Debug)]
pub struct Gift {
    pub track_name: String,
    pub artist_name: String,
    pub release_name: String,
    pub caa_release_mbid: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CityItem {
    pub city: String,
    pub country: String,
    pub region: String,
    pub listeners: u64,
}

#[derive(Clone, Debug)]
pub struct CityArtistStats {
    pub monthly_listeners: u64,
    pub cities: Vec<CityItem>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SharedCity {
    pub city: String,
    pub country: String,
    pub region: String,
    pub artist_count: usize,
}

pub fn normalize(value: &str) -> String {
    value
        .nfkd()
        .filter(|character| character.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Main two artists plus up to two niche choices, without duplicates.
pub fn select_artists(artists: &[ArtistInput]) -> Vec<ArtistInput> {
    let mut selected = Vec::new();
    let mut seen = HashSet::new();
    for artist in artists.iter().take(2) {
        if seen.insert(normalize(&artist.name)) {
            selected.push(artist.clone());
        }
    }
    let mut niche = artists.iter().skip(2).collect::<Vec<_>>();
    niche.sort_by_key(|artist| (artist.play_count, artist.total_seconds));
    for artist in niche {
        if selected.len() >= 4 {
            break;
        }
        if seen.insert(normalize(&artist.name)) {
            selected.push(artist.clone());
        }
    }
    selected
}

/// Scrobble farms are not plausible human twins. Blank names and zero-listen
/// rows are excluded too; no synthetic replacement is ever produced.
pub fn listeners_from(payload: &Value) -> Vec<Listener> {
    payload
        .get("listeners")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|entry| {
            let user_name = entry.get("user_name")?.as_str()?.trim();
            let listen_count = entry.get("listen_count")?.as_u64()?;
            if user_name.is_empty()
                || user_name.chars().count() > 80
                || listen_count == 0
                || listen_count > 50_000
            {
                return None;
            }
            Some(Listener {
                user_name: user_name.to_string(),
                listen_count,
            })
        })
        .collect()
}

/// Wrapped artists that really occur in the candidate's own ListenBrainz list.
pub fn shared_artists(wrapped: &[ArtistInput], payload: &Value) -> Vec<String> {
    let twin = payload
        .get("artists")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
        .iter()
        .filter_map(|entry| entry.get("artist_name")?.as_str().map(normalize))
        .collect::<HashSet<_>>();
    wrapped
        .iter()
        .filter(|artist| twin.contains(&normalize(&artist.name)))
        .map(|artist| artist.name.clone())
        .collect()
}

/// More real shared artists wins, then direct cross-artist listener overlap,
/// then the smaller listen count (a light scrobble-farm penalty).
pub fn better_candidate(candidate: &CandidateScore, current: &CandidateScore) -> bool {
    candidate.shared.len() > current.shared.len()
        || (candidate.shared.len() == current.shared.len()
            && (candidate.direct_matches > current.direct_matches
                || (candidate.direct_matches == current.direct_matches
                    && candidate.listen_count < current.listen_count)))
}

/// Sums all seven real daily-activity rows, then finds the busiest three-hour
/// window. Hours wrap at midnight, so 22:00-01:00 is a valid answer.
pub fn peak_window(payload: &Value) -> Option<PeakWindow> {
    let activity = payload.get("daily_activity")?.as_object()?;
    let mut hours = [0_u64; 24];
    let mut found = false;
    for (_, entries) in activity {
        for entry in entries.as_array().into_iter().flatten() {
            let Some(hour) = entry.get("hour").and_then(Value::as_u64) else {
                continue;
            };
            let count = entry.get("listen_count").and_then(Value::as_u64).unwrap_or(0);
            if hour < 24 {
                hours[hour as usize] = hours[hour as usize].saturating_add(count);
                found |= count > 0;
            }
        }
    }
    if !found {
        return None;
    }
    let mut best_start = 0;
    let mut best_total = 0;
    for start in 0..24 {
        let total = (0..3).map(|offset| hours[(start + offset) % 24]).sum();
        if total > best_total {
            best_total = total;
            best_start = start;
        }
    }
    Some(PeakWindow {
        start_hour: best_start as u8,
        end_hour: ((best_start + 3) % 24) as u8,
    })
}

pub fn owned_key(track_name: &str, artist_name: &str) -> String {
    format!("{}|{}", normalize(track_name), normalize(artist_name))
}

/// Picks the candidate's highest real recording that is not in the listener's
/// library and has not already appeared in this response page.
pub fn choose_gift(payload: &Value, owned: &HashSet<String>) -> Option<Gift> {
    let mut seen = HashSet::new();
    for entry in payload
        .get("recordings")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
    {
        let track_name = entry.get("track_name")?.as_str()?.trim();
        let artist_name = entry.get("artist_name")?.as_str()?.trim();
        if track_name.is_empty() || artist_name.is_empty() {
            continue;
        }
        let key = owned_key(track_name, artist_name);
        if owned.contains(&key) || !seen.insert(key) {
            continue;
        }
        return Some(Gift {
            track_name: track_name.to_string(),
            artist_name: artist_name.to_string(),
            release_name: entry
                .get("release_name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            caa_release_mbid: entry
                .get("caa_release_mbid")
                .and_then(Value::as_str)
                .map(str::to_string),
        });
    }
    None
}

/// Cities are compared by real listener density, never by invented locations.
/// A city heard for several shared artists gets a small intersection bonus.
pub fn choose_city(artists: &[CityArtistStats]) -> Option<SharedCity> {
    let mut cities: HashMap<String, (String, String, String, f64, usize)> = HashMap::new();
    for artist in artists {
        if artist.monthly_listeners == 0 {
            continue;
        }
        for item in &artist.cities {
            if item.city.trim().is_empty() || item.country.trim().is_empty() {
                continue;
            }
            let key = format!("{}|{}", normalize(&item.city), normalize(&item.country));
            let density = item.listeners as f64 / artist.monthly_listeners as f64;
            let entry = cities.entry(key).or_insert_with(|| {
                (item.city.clone(), item.country.clone(), item.region.clone(), 0.0, 0)
            });
            entry.3 += density;
            entry.4 += 1;
        }
    }
    cities
        .into_values()
        .map(|(city, country, region, density, artist_count)| {
            let score = density * (1.0 + 0.25 * artist_count.saturating_sub(1) as f64);
            (SharedCity { city, country, region, artist_count }, score)
        })
        .max_by(|(_, left), (_, right)| left.total_cmp(right))
        .map(|(city, _)| city)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn artist(name: &str, plays: u64) -> ArtistInput {
        ArtistInput { name: name.into(), play_count: plays, total_seconds: plays * 180 }
    }

    #[test]
    fn selection_keeps_main_and_niche_artists_without_duplicates() {
        let artists = vec![artist("A", 100), artist("B", 80), artist("C", 4), artist("D", 2), artist("E", 1)];
        let names = select_artists(&artists).into_iter().map(|entry| entry.name).collect::<Vec<_>>();
        assert_eq!(names, vec!["A", "B", "E", "D"]);
    }

    #[test]
    fn listener_filter_rejects_scrobble_farms_and_empty_names() {
        let listeners = listeners_from(&json!({"listeners": [
            {"user_name":"real","listen_count":120},
            {"user_name":"farm","listen_count":50001},
            {"user_name":"","listen_count":10},
            {"user_name":"zero","listen_count":0}
        ]}));
        assert_eq!(listeners.len(), 1);
        assert_eq!(listeners[0].user_name, "real");
    }

    #[test]
    fn candidate_scoring_requires_real_overlap_and_prefers_intersection() {
        let wrapped = vec![artist("Rick Astley", 100), artist("Niche", 5)];
        let payload = json!({"artists":[{"artist_name":"rick astley"}]});
        let one = CandidateScore { shared: shared_artists(&wrapped, &payload), direct_matches: 1, listen_count: 100 };
        let two = CandidateScore { shared: shared_artists(&wrapped, &payload), direct_matches: 2, listen_count: 100 };
        assert!(better_candidate(&two, &one));
        assert!(!better_candidate(&one, &two));
    }

    #[test]
    fn three_hour_peak_wraps_after_midnight() {
        let payload = json!({"daily_activity": {
            "Monday":[{"hour":22,"listen_count":10},{"hour":23,"listen_count":9}],
            "Tuesday":[{"hour":0,"listen_count":8},{"hour":12,"listen_count":1}]
        }});
        assert_eq!(peak_window(&payload), Some(PeakWindow { start_hour: 22, end_hour: 1 }));
        assert_eq!(peak_window(&json!({"daily_activity":{"Monday":[]}})), None);
    }

    #[test]
    fn gift_skips_owned_tracks_and_duplicates() {
        let payload = json!({"recordings": [
            {"track_name":"Owned","artist_name":"Artist"},
            {"track_name":"Gift","artist_name":"Artist","release_name":"Album","caa_release_mbid":"mbid"},
            {"track_name":"Gift","artist_name":"Artist"}
        ]});
        let owned = HashSet::from([owned_key("Owned", "Artist")]);
        let gift = choose_gift(&payload, &owned).expect("gift");
        assert_eq!(gift.track_name, "Gift");
        assert_eq!(gift.caa_release_mbid.as_deref(), Some("mbid"));
    }

    #[test]
    fn city_scoring_uses_density_and_shared_artist_bonus() {
        let stats = vec![
            CityArtistStats { monthly_listeners: 1000, cities: vec![CityItem { city: "Berlin".into(), country: "Germany".into(), region: "Berlin".into(), listeners: 100 }] },
            CityArtistStats { monthly_listeners: 500, cities: vec![CityItem { city: "berlin".into(), country: "Germany".into(), region: "Berlin".into(), listeners: 50 }] },
        ];
        let city = choose_city(&stats).expect("city");
        assert_eq!(city.city, "Berlin");
        assert_eq!(city.artist_count, 2);
        assert_eq!(choose_city(&[]), None);
    }
}
