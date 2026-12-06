use std::time::Duration;

use serde_json::Value;
use tokio::sync::watch;

use crate::transfer_state::TransferState;

#[derive(Clone, Debug)]
pub struct RemoteTrack {
    pub file_name: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub cover_file: Option<String>,
    pub external_id: Option<String>,
    pub origin: Option<String>,
    pub library_id: Option<String>,
}

pub fn safe_transfer_name(input: &str) -> Option<String> {
    let name = input.trim();
    if name.is_empty()
        || name.len() > 255
        || name.starts_with('.')
        || name == ".."
        || name.contains(['/', '\\', '\0'])
    {
        return None;
    }
    let extension = std::path::Path::new(name)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    const EXTENSIONS: &[&str] = &[
        ".mp3", ".m4a", ".opus", ".ogg", ".oga", ".webm", ".wav", ".flac", ".aac", ".mp4", ".m4v",
        ".mkv", ".mov",
    ];
    EXTENSIONS
        .contains(&extension.as_str())
        .then(|| name.to_string())
}

pub fn safe_cover_name(input: &str) -> Option<String> {
    let name = input.trim();
    if name.is_empty()
        || name.len() > 255
        || name.starts_with('.')
        || name.contains(['/', '\\', '\0'])
    {
        return None;
    }
    let extension = std::path::Path::new(name)
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    matches!(extension.as_str(), ".jpg" | ".jpeg" | ".png" | ".webp").then(|| name.to_string())
}

pub fn safe_external_id(input: &str) -> Option<String> {
    let id = input.trim();
    regex::Regex::new(r"^(youtube|spotify)-[A-Za-z0-9_.-]{1,160}$")
        .unwrap()
        .is_match(id)
        .then(|| id.to_string())
}

pub fn safe_library_id(input: &str) -> Option<String> {
    let id = input.trim();
    (!id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')))
    .then(|| id.to_string())
}

pub async fn fetch(
    state: &TransferState,
    url: &str,
    token: Option<&str>,
    mut cancel: watch::Receiver<bool>,
    timeout_ms: Option<u64>,
) -> Result<reqwest::Response, String> {
    let mut request = state
        .client
        .get(url)
        .header("x-turkify-client", "1");
    if let Some(token) = token.filter(|token| !token.is_empty()) {
        request = request.header(reqwest::header::COOKIE, format!("turkify_lan={token}"));
    }
    let send = request.send();
    let work = async {
        if let Some(timeout) = timeout_ms {
            tokio::time::timeout(Duration::from_millis(timeout), send)
                .await
                .map_err(|_| "Istek zaman asimina ugradi.".to_string())?
        } else {
            send.await
        }
        .map_err(|error| error.to_string())
    };
    tokio::select! {
        result = work => result,
        _ = cancel.changed() => Err("This operation was aborted".into()),
    }
}

pub async fn http_error(response: reqwest::Response) -> String {
    let status = response.status().as_u16();
    let reason = response.json::<Value>().await.ok().and_then(|body| {
        body.get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|error| !error.is_empty())
            .map(str::to_string)
    });
    reason
        .map(|reason| format!("HTTP {status}: {reason}"))
        .unwrap_or_else(|| format!("HTTP {status}"))
}

pub async fn remote_tracks(
    state: &TransferState,
    device_url: &str,
    token: Option<&str>,
    cancel: watch::Receiver<bool>,
) -> Result<Vec<RemoteTrack>, String> {
    let response = fetch(
        state,
        &format!("{device_url}/api/media/list"),
        token,
        cancel,
        None,
    )
    .await?;
    if response.status() == reqwest::StatusCode::FORBIDDEN {
        return Err("Ana cihaz reddetti. Cihazi eslesme adresiyle yeniden ekle.".into());
    }
    if !response.status().is_success() {
        return Err(format!(
            "Ana cihaz listeyi vermedi (HTTP {}).",
            response.status().as_u16()
        ));
    }
    let data = response
        .json::<Value>()
        .await
        .map_err(|error| error.to_string())?;
    let Some(items) = data.as_array() else {
        return Err("Ana cihaz beklenmeyen bir liste dondu.".into());
    };
    let mut output = Vec::new();
    for item in items {
        let Some(record) = item.as_object() else {
            continue;
        };
        let Some(file_name) = record
            .get("fileName")
            .and_then(Value::as_str)
            .and_then(safe_transfer_name)
        else {
            continue;
        };
        let text = |key: &str| record.get(key).and_then(Value::as_str).map(str::to_string);
        output.push(RemoteTrack {
            file_name,
            title: text("title"),
            artist: text("artist"),
            album: text("album"),
            cover_file: record
                .get("coverFile")
                .and_then(Value::as_str)
                .and_then(safe_cover_name),
            external_id: record
                .get("externalId")
                .and_then(Value::as_str)
                .and_then(safe_external_id),
            origin: text("origin")
                .filter(|origin| matches!(origin.as_str(), "spotify" | "youtube")),
            library_id: record
                .get("libraryId")
                .and_then(Value::as_str)
                .and_then(safe_library_id),
        });
    }
    Ok(output)
}

pub async fn remote_library(
    state: &TransferState,
    device_url: &str,
    token: Option<&str>,
    cancel: watch::Receiver<bool>,
) -> Result<Value, String> {
    let response = fetch(
        state,
        &format!("{device_url}/api/library"),
        token,
        cancel,
        Some(20_000),
    )
    .await?;
    if !response.status().is_success() {
        return Err(format!(
            "Listeler alinamadi (HTTP {}).",
            response.status().as_u16()
        ));
    }
    let body = response
        .json::<Value>()
        .await
        .map_err(|error| error.to_string())?;
    Ok(body.get("state").cloned().unwrap_or(Value::Null))
}

pub async fn remote_settings(
    state: &TransferState,
    device_url: &str,
    token: Option<&str>,
    cancel: watch::Receiver<bool>,
) -> Result<Value, String> {
    let response = fetch(
        state,
        &format!("{device_url}/api/device-keys"),
        token,
        cancel,
        Some(20_000),
    )
    .await?;
    if !response.status().is_success() {
        return Err(format!(
            "Ayarlar alinamadi (HTTP {}).",
            response.status().as_u16()
        ));
    }
    let body = response
        .json::<Value>()
        .await
        .map_err(|error| error.to_string())?;
    Ok(body.get("bundle").cloned().unwrap_or(Value::Null))
}
