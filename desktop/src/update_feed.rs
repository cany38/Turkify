use serde_json::{json, Value};

pub const UPDATER_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDBBMUVEMjRFN0Y0ODk5NTgKUldSWW1VaC9UdEllQ3FsZEI5QkRGb3BDUmYrdGhOeUpoQmUvOCt5RXU2a3ovR3NvT1c1a040a2gK";
pub const UPDATER_ENDPOINT: &str =
    "https://github.com/cany38/Turkify/releases/latest/download/latest.json";

/// The version comparison the updater UI depends on. SemVer numeric cores only;
/// a pre-release suffix is ignored because the release feed carries final builds.
pub fn is_newer(remote: &str, current: &str) -> bool {
    fn core(value: &str) -> Vec<u64> {
        value
            .trim()
            .trim_start_matches('v')
            .split(['-', '+'])
            .next()
            .unwrap_or_default()
            .split('.')
            .map(|part| part.parse::<u64>().unwrap_or(0))
            .collect()
    }
    let (left, right) = (core(remote), core(current));
    for index in 0..left.len().max(right.len()) {
        let a = left.get(index).copied().unwrap_or(0);
        let b = right.get(index).copied().unwrap_or(0);
        if a != b {
            return a > b;
        }
    }
    false
}

/// Builds the status body from an already fetched `latest.json`.
/// `supported` is false when the platform key has no installable artifact.
pub fn status_from_feed(
    feed: Option<&Value>,
    current: &str,
    target: &str,
    supported: bool,
) -> Value {
    let empty = json!({});
    let feed = feed.and_then(Value::as_object).unwrap_or_else(|| {
        empty.as_object().expect("object literal")
    });
    let target_present = feed.get("platforms").and_then(Value::as_object)
        .map(|platforms| platforms.contains_key(target))
        .unwrap_or(false);
    let supported = supported && target_present;
    let version = feed.get("version").and_then(Value::as_str);
    let available = supported
        && version.map(|value| is_newer(value, current)).unwrap_or(false);
    json!({
        "current": current,
        "available": available,
        "version": if available { version.map(Value::from).unwrap_or(Value::Null) } else { Value::Null },
        "notes": feed.get("notes").cloned().unwrap_or(Value::Null),
        "notes_i18n": feed.get("notes_i18n").cloned().unwrap_or(Value::Null),
        "date": feed.get("pub_date").cloned().unwrap_or(Value::Null),
        "supported": supported,
    })
}

/// Release page a card opens when this platform has no installable artifact.
pub fn releases_url() -> &'static str {
    "https://github.com/cany38/Turkify/releases/latest"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newer_versions_are_recognised_and_equal_or_older_are_not() {
        assert!(is_newer("1.1.0", "1.0.0"));
        assert!(is_newer("v1.10", "1.9.9"));
        assert!(!is_newer("1.0.0", "1.0.0"));
        assert!(!is_newer("0.9", "1.0.0"));
        assert!(!is_newer("junk", "1.0.0"));
    }

    #[test]
    fn feed_reports_available_only_when_the_target_platform_exists() {
        let feed = json!({
            "version": "1.1.0",
            "notes": "x",
            "notes_i18n": {"tr": "x-tr", "en": "x-en"},
            "pub_date": "2026-12-01T00:00:00Z",
            "platforms": {"windows-x86_64": {"url": "u", "signature": "s"}}
        });
        let windows = status_from_feed(Some(&feed), "1.0.0", "windows-x86_64", true);
        assert_eq!(windows["available"], json!(true));
        assert_eq!(windows["supported"], json!(true));
        assert_eq!(windows["version"], json!("1.1.0"));
        assert_eq!(windows["notes_i18n"]["en"], json!("x-en"));
        let mac = status_from_feed(Some(&feed), "1.0.0", "darwin-aarch64", true);
        assert_eq!(mac["available"], json!(false));
        assert_eq!(mac["supported"], json!(false));
        let unsupported = status_from_feed(Some(&feed), "1.0.0", "windows-x86_64", false);
        assert_eq!(unsupported["available"], json!(false));
    }

    #[test]
    fn a_missing_feed_is_an_honest_error_not_a_fake_update() {
        let status = status_from_feed(None, "1.0.0", "windows-x86_64", true);
        assert_eq!(status["available"], json!(false));
        assert_eq!(status["version"], Value::Null);
        assert_eq!(status["supported"], json!(false));
    }

    #[test]
    fn production_endpoint_and_key_are_fixed() {
        assert!(UPDATER_ENDPOINT.starts_with("https://github.com/cany38/Turkify/releases/"));
        assert!(UPDATER_ENDPOINT.ends_with("/latest.json"));
        assert!(!UPDATER_PUBKEY.is_empty());
        assert!(releases_url().starts_with("https://github.com/cany38/Turkify/releases/"));
    }
}
