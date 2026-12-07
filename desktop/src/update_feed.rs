use serde_json::{json, Value};

pub const UPDATER_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDBBMUVEMjRFN0Y0ODk5NTgKUldSWW1VaC9UdEllQ3FsZEI5QkRGb3BDUmYrdGhOeUpoQmUvOCt5RXU2a3ovR3NvT1c1a040a2gK";
pub const UPDATER_ENDPOINT: &str =
    "https://github.com/cany38/Turkify/releases/latest/download/latest.json";

/// One parsed SemVer version, compared the way the updater plugin compares it.
///
/// The feed and the plugin disagree if this is hand-rolled with `split('.')`:
/// `v1.10` and `1.10` are not SemVer at all (the plugin's `Version::parse`
/// rejects them), and `1.5.0-rc.1` is OLDER than `1.5.0`, not equal to it.
/// A version that does not parse is never "newer".
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<Identifier>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Identifier {
    Numeric(u64),
    Text(String),
}

impl SemVer {
    /// Strict SemVer: `major.minor.patch[-pre][+build]`, optional leading `v`.
    /// Missing parts, empty identifiers and numeric identifiers with leading
    /// zeroes are rejected, exactly like `semver::Version::parse`.
    pub fn parse(value: &str) -> Option<Self> {
        let text = value.trim();
        let text = text.strip_prefix('v').unwrap_or(text);
        let text = text.split('+').next().unwrap_or("");
        let (core, pre) = match text.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (text, None),
        };
        let mut parts = core.split('.');
        let major = parse_numeric(parts.next()?)?;
        let minor = parse_numeric(parts.next()?)?;
        let patch = parse_numeric(parts.next()?)?;
        if parts.next().is_some() {
            return None;
        }
        let pre = match pre {
            None => Vec::new(),
            Some(raw) => {
                if raw.is_empty() {
                    return None;
                }
                let mut identifiers = Vec::new();
                for part in raw.split('.') {
                    if part.is_empty() {
                        return None;
                    }
                    match parse_numeric(part) {
                        Some(number) => identifiers.push(Identifier::Numeric(number)),
                        None => {
                            if !part
                                .chars()
                                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
                            {
                                return None;
                            }
                            identifiers.push(Identifier::Text(part.to_string()));
                        }
                    }
                }
                identifiers
            }
        };
        Some(Self {
            major,
            minor,
            patch,
            pre,
        })
    }

    /// SemVer precedence: a pre-release sorts before its final release.
    fn is_newer_than(&self, other: &Self) -> bool {
        let left = (self.major, self.minor, self.patch);
        let right = (other.major, other.minor, other.patch);
        if left != right {
            return left > right;
        }
        match (self.pre.is_empty(), other.pre.is_empty()) {
            // Same core, one is a pre-release: the final release wins.
            (true, true) => false,
            (true, false) => true,
            (false, true) => false,
            (false, false) => compare_pre(&self.pre, &other.pre) == std::cmp::Ordering::Greater,
        }
    }
}

fn parse_numeric(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    // SemVer forbids leading zeroes ("01" is not a valid numeric identifier).
    if value.len() > 1 && value.starts_with('0') {
        return None;
    }
    value.parse::<u64>().ok()
}

fn compare_pre(left: &[Identifier], right: &[Identifier]) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    for index in 0..left.len().max(right.len()) {
        match (left.get(index), right.get(index)) {
            (None, None) => return Ordering::Equal,
            // A shorter identifier list has lower precedence.
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(a), Some(b)) => {
                let order = match (a, b) {
                    (Identifier::Numeric(a), Identifier::Numeric(b)) => a.cmp(b),
                    // Numeric identifiers always sort before alphanumeric ones.
                    (Identifier::Numeric(_), Identifier::Text(_)) => Ordering::Less,
                    (Identifier::Text(_), Identifier::Numeric(_)) => Ordering::Greater,
                    (Identifier::Text(a), Identifier::Text(b)) => a.cmp(b),
                };
                if order != Ordering::Equal {
                    return order;
                }
            }
        }
    }
    Ordering::Equal
}

/// The version comparison the updater UI depends on.
///
/// Both sides must be valid SemVer; an unreadable version (e.g. the old feed
/// shape `v1.10`) is never newer, so the UI cannot offer an update the plugin
/// would then refuse.
pub fn is_newer(remote: &str, current: &str) -> bool {
    let (Some(remote), Some(current)) = (SemVer::parse(remote), SemVer::parse(current)) else {
        return false;
    };
    remote.is_newer_than(&current)
}

/// Whether a `platforms.<target>` entry is installable: a parseable `url` and a
/// non-empty `signature`. The updater plugin deserializes these strictly; the
/// status must not claim support for an entry it would reject.
fn platform_entry<'a>(feed: &'a serde_json::Map<String, Value>, target: &str) -> Option<&'a Value> {
    let platforms = feed.get("platforms")?.as_object()?;
    // Bundle-specific keys win over the base key, the same order the updater
    // plugin resolves the target in.
    for suffix in ["nsis", "msi", "app", "appimage", "deb", "rpm"] {
        if let Some(entry) = platforms.get(&format!("{target}-{suffix}")) {
            return Some(entry);
        }
    }
    platforms.get(target)
}

fn entry_is_installable(entry: &Value) -> bool {
    let Some(object) = entry.as_object() else {
        return false;
    };
    let url_ok = object
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .and_then(|url| url::Url::parse(url).ok())
        .is_some();
    let signature_ok = object
        .get("signature")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_some_and(|signature| !signature.is_empty());
    url_ok && signature_ok
}

/// `pub_date` must be RFC3339 when present; the plugin refuses the feed otherwise.
fn pub_date_is_valid(value: Option<&Value>) -> bool {
    let Some(value) = value else {
        return true;
    };
    let Some(text) = value.as_str() else {
        return false;
    };
    let text = text.trim();
    let bytes = text.as_bytes();
    // YYYY-MM-DDTHH:MM:SS
    if bytes.len() < 19 {
        return false;
    }
    let digits = |range: std::ops::Range<usize>| bytes[range].iter().all(u8::is_ascii_digit);
    let shape_ok = digits(0..4)
        && bytes[4] == b'-'
        && digits(5..7)
        && bytes[7] == b'-'
        && digits(8..10)
        && (bytes[10] == b'T' || bytes[10] == b't' || bytes[10] == b' ')
        && digits(11..13)
        && bytes[13] == b':'
        && digits(14..16)
        && bytes[16] == b':'
        && digits(17..19);
    if !shape_ok {
        return false;
    }
    // Optional fraction and a mandatory offset (Z or ±HH:MM).
    let rest = &text[19..];
    let rest = match rest.strip_prefix('.') {
        Some(fraction) => {
            let digits_len = fraction
                .bytes()
                .take_while(u8::is_ascii_digit)
                .count();
            if digits_len == 0 {
                return false;
            }
            &fraction[digits_len..]
        }
        None => rest,
    };
    if rest == "Z" || rest == "z" {
        return true;
    }
    let offset = rest.as_bytes();
    offset.len() == 6
        && (offset[0] == b'+' || offset[0] == b'-')
        && offset[1].is_ascii_digit()
        && offset[2].is_ascii_digit()
        && offset[3] == b':'
        && offset[4].is_ascii_digit()
        && offset[5].is_ascii_digit()
}

/// Builds the status body from an already fetched `latest.json`.
/// `supported` is false when the platform key has no installable artifact, the
/// feed version is not valid SemVer, or the release metadata is malformed.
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
    let entry = platform_entry(feed, target);
    let target_present = entry.is_some_and(entry_is_installable);
    let supported = supported && target_present;
    let version = feed.get("version").and_then(Value::as_str);
    let version_valid = version.and_then(SemVer::parse).is_some();
    let date_valid = pub_date_is_valid(feed.get("pub_date"));
    let available = supported
        && version_valid
        && date_valid
        && version.is_some_and(|value| is_newer(value, current));
    json!({
        "current": current,
        "available": available,
        "version": if available { version.map(Value::from).unwrap_or(Value::Null) } else { Value::Null },
        "notes": feed.get("notes").cloned().unwrap_or(Value::Null),
        "notes_i18n": feed.get("notes_i18n").cloned().unwrap_or(Value::Null),
        "date": if date_valid { feed.get("pub_date").cloned().unwrap_or(Value::Null) } else { Value::Null },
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
        assert!(is_newer("1.10.0", "1.9.9"));
        assert!(!is_newer("1.0.0", "1.0.0"));
        assert!(!is_newer("0.9.0", "1.0.0"));
        assert!(!is_newer("junk", "1.0.0"));
    }

    #[test]
    fn a_two_part_version_is_not_semver_and_never_wins() {
        // The plugin parses with `semver::Version`, which needs major.minor.patch.
        assert!(!is_newer("v1.10", "1.9.9"));
        assert!(!is_newer("1.10", "1.9.9"));
        assert!(!is_newer("1.5", "1.4.9"));
    }

    #[test]
    fn prerelease_sorts_before_its_final_release() {
        assert!(is_newer("1.5.0", "1.5.0-rc.1"));
        assert!(!is_newer("1.5.0-rc.1", "1.5.0"));
        assert!(is_newer("1.5.0-rc.2", "1.5.0-rc.1"));
        assert!(!is_newer("1.5.0-rc.1", "1.5.0-rc.1"));
        assert!(is_newer("1.0.0-alpha", "1.0.0-1"));
        assert!(!is_newer("1.0.0-1", "1.0.0-alpha"));
        // A shorter pre-release list is lower.
        assert!(is_newer("1.0.0-alpha.1", "1.0.0-alpha"));
    }

    #[test]
    fn build_metadata_does_not_change_precedence() {
        assert!(!is_newer("1.5.0+build2", "1.5.0+build1"));
        assert!(is_newer("1.5.1+build1", "1.5.0"));
    }

    #[test]
    fn feed_reports_available_only_when_the_target_platform_exists() {
        let feed = json!({
            "version": "1.1.0",
            "notes": "x",
            "notes_i18n": {"tr": "x-tr", "en": "x-en"},
            "pub_date": "2026-12-01T00:00:00Z",
            "platforms": {"windows-x86_64": {"url": "https://example.com/a.exe", "signature": "s"}}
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
    fn a_target_without_url_or_signature_is_not_supported() {
        let no_url = json!({
            "version": "1.1.0",
            "platforms": {"windows-x86_64": {"signature": "s"}}
        });
        assert_eq!(
            status_from_feed(Some(&no_url), "1.0.0", "windows-x86_64", true)["supported"],
            json!(false)
        );
        let no_signature = json!({
            "version": "1.1.0",
            "platforms": {"windows-x86_64": {"url": "https://example.com/a.exe"}}
        });
        assert_eq!(
            status_from_feed(Some(&no_signature), "1.0.0", "windows-x86_64", true)["supported"],
            json!(false)
        );
        let blank = json!({
            "version": "1.1.0",
            "platforms": {"windows-x86_64": {"url": "  ", "signature": " "}}
        });
        assert_eq!(
            status_from_feed(Some(&blank), "1.0.0", "windows-x86_64", true)["supported"],
            json!(false)
        );
        let bad_url = json!({
            "version": "1.1.0",
            "platforms": {"windows-x86_64": {"url": "not a url", "signature": "s"}}
        });
        assert_eq!(
            status_from_feed(Some(&bad_url), "1.0.0", "windows-x86_64", true)["supported"],
            json!(false)
        );
    }

    #[test]
    fn a_bundle_specific_target_key_is_honoured() {
        let feed = json!({
            "version": "1.1.0",
            "platforms": {"windows-x86_64-nsis": {"url": "https://example.com/a.exe", "signature": "s"}}
        });
        let status = status_from_feed(Some(&feed), "1.0.0", "windows-x86_64", true);
        assert_eq!(status["supported"], json!(true));
        assert_eq!(status["available"], json!(true));
    }

    #[test]
    fn an_invalid_version_or_date_is_not_an_available_update() {
        let bad_version = json!({
            "version": "v1.10",
            "platforms": {"windows-x86_64": {"url": "https://example.com/a.exe", "signature": "s"}}
        });
        let status = status_from_feed(Some(&bad_version), "1.9.9", "windows-x86_64", true);
        assert_eq!(status["available"], json!(false));
        assert_eq!(status["version"], Value::Null);

        let bad_date = json!({
            "version": "1.1.0",
            "pub_date": "yesterday",
            "platforms": {"windows-x86_64": {"url": "https://example.com/a.exe", "signature": "s"}}
        });
        let status = status_from_feed(Some(&bad_date), "1.0.0", "windows-x86_64", true);
        assert_eq!(status["available"], json!(false));
        assert_eq!(status["date"], Value::Null);
    }

    #[test]
    fn production_endpoint_and_key_are_fixed() {
        assert!(UPDATER_ENDPOINT.starts_with("https://github.com/cany38/Turkify/releases/"));
        assert!(UPDATER_ENDPOINT.ends_with("/latest.json"));
        assert!(!UPDATER_PUBKEY.is_empty());
        assert!(releases_url().starts_with("https://github.com/cany38/Turkify/releases/"));
    }
}
