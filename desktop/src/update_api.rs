use std::time::Duration;

use base64::Engine as _;
use bytes::Bytes;
use http::{header::HeaderValue, Method, Response, StatusCode};
use http_body::Frame;
use http_body_util::{BodyExt, Full, StreamBody};
use serde_json::json;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

use crate::media::ResponseBody;
use crate::update_feed::{status_from_feed, UPDATER_ENDPOINT};

fn target() -> &'static str {
    // The updater plugin resolves its target as `{os}-{arch}` using the same
    // mapping as below; a hard-coded `x86_64` hides updates on other builds
    // and offers artifacts the plugin cannot match.
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x86_64",
        "x86" | "i686" => "i686",
        "aarch64" => "aarch64",
        "arm" | "armv7" => "armv7",
        "riscv64" => "riscv64",
        _ => "unknown",
    };
    #[cfg(target_os = "windows")]
    {
        match arch {
            "x86_64" => "windows-x86_64",
            "i686" => "windows-i686",
            "aarch64" => "windows-aarch64",
            _ => "windows-unknown",
        }
    }
    #[cfg(target_os = "linux")]
    {
        match arch {
            "x86_64" => "linux-x86_64",
            "i686" => "linux-i686",
            "aarch64" => "linux-aarch64",
            "armv7" => "linux-armv7",
            "riscv64" => "linux-riscv64",
            _ => "linux-unknown",
        }
    }
    #[cfg(target_os = "macos")]
    {
        match arch {
            "x86_64" => "darwin-x86_64",
            "aarch64" => "darwin-aarch64",
            _ => "darwin-unknown",
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        "unknown"
    }
}

#[cfg(target_os = "linux")]
fn platform_supported() -> bool {
    std::env::var_os("APPIMAGE").is_some()
}

#[cfg(not(target_os = "linux"))]
fn platform_supported() -> bool {
    true
}

fn identifier_is_production(identifier: &str) -> bool {
    identifier == "com.cany38.turkify.desktop"
}

fn identifier_supported(app: &AppHandle) -> bool {
    identifier_is_production(&app.config().identifier)
}

fn json_response(status: StatusCode, value: serde_json::Value) -> Response<ResponseBody> {
    let body = serde_json::to_vec(&value).unwrap_or_default();
    let mut response = Response::new(
        Full::new(Bytes::from(body))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(http::header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn version_core(value: &str) -> Vec<u64> {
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

pub(crate) fn same_release_version(left: &str, right: &str) -> bool {
    let left = version_core(left);
    let right = version_core(right);
    (0..left.len().max(right.len())).all(|index| {
        left.get(index).copied().unwrap_or(0) == right.get(index).copied().unwrap_or(0)
    })
}

/// Reads the version recorded in a minisign signature's trusted comment.
/// `latest.json` stores the base64-encoded signature file.
pub(crate) fn signed_version_from_signature(signature: &str) -> Option<String> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(signature.trim())
        .ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let comment = text
        .lines()
        .find_map(|line| line.strip_prefix("trusted comment:"))?
        .trim();
    comment
        .split('\t')
        .find_map(|field| field.strip_prefix("version:"))
        .map(str::to_string)
}

/// Binds the three version values an update must agree on: the feed, the
/// updater's selected release, and the version inside the signed artifact's
/// trusted comment. The Tauri plugin enforces the latter at install time when
/// `requireSignedVersion` is set; this check fails earlier with a clear error
/// and also covers the status/install path we expose.
pub(crate) fn verify_update_version_binding(
    feed: &serde_json::Value,
    target: &str,
    announced_version: &str,
    signature: &str,
) -> Result<(), String> {
    let feed_version = feed
        .get("version")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Güncelleme akışında sürüm yok.".to_string())?;
    if !same_release_version(feed_version, announced_version) {
        return Err(format!(
            "Akış sürümü ({feed_version}) seçilen sürümle ({announced_version}) eşleşmiyor."
        ));
    }
    let feed_signature = feed
        .get("platforms")
        .and_then(serde_json::Value::as_object)
        .and_then(|platforms| platforms.get(target))
        .and_then(|platform| platform.get("signature"))
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "Güncelleme akışında imza yok.".to_string())?;
    if feed_signature.trim() != signature.trim() {
        return Err("Seçilen imza akıştaki imzayla eşleşmiyor.".into());
    }
    let signed = signed_version_from_signature(signature)
        .ok_or_else(|| "İmza sürüm bilgisi taşımıyor.".to_string())?;
    if !same_release_version(&signed, announced_version) {
        return Err(format!(
            "İmzalı sürüm ({signed}) akış sürümüyle ({announced_version}) eşleşmiyor."
        ));
    }
    Ok(())
}

async fn fetch_feed() -> Result<serde_json::Value, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .get(UPDATER_ENDPOINT)
        .header("User-Agent", "Turkify-updater")
        .send()
        .await
        .map_err(|error| format!("Güncelleme sunucusuna ulaşılamadı: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Güncelleme sunucusu {status} döndü."));
    }
    response
        .json::<serde_json::Value>()
        .await
        .map_err(|error| format!("Güncelleme bilgisi okunamadı: {error}"))
}

pub async fn handle_update_request(
    request: http::Request<hyper::body::Incoming>,
    app: &AppHandle,
) -> Response<ResponseBody> {
    let supported = identifier_supported(app) && platform_supported();
    match (request.method(), request.uri().path()) {
        (&Method::GET, "/api/update/status") => {
            let current = current_version(app);
            match fetch_feed().await {
                Ok(feed) => json_response(
                    StatusCode::OK,
                    status_from_feed(Some(&feed), &current, target(), supported),
                ),
                Err(error) => json_response(StatusCode::BAD_GATEWAY, json!({"error": error})),
            }
        }
        (&Method::POST, "/api/update/install") => {
            if !supported {
                return json_response(
                    StatusCode::CONFLICT,
                    json!({"error": "Bu platformda uygulama içi güncelleme yok."}),
                );
            }
            install_response(app.clone()).await
        }
        _ => json_response(StatusCode::METHOD_NOT_ALLOWED, json!({"error": "Desteklenmeyen istek."})),
    }
}

fn send_event(tx: &tokio::sync::mpsc::UnboundedSender<Bytes>, value: serde_json::Value) {
    let mut line = value.to_string();
    line.push('\n');
    let _ = tx.send(Bytes::from(line));
}

fn download_progress(downloaded: &mut u64, chunk: usize, total: Option<u64>) -> serde_json::Value {
    *downloaded = downloaded.saturating_add(chunk as u64);
    let percent = total
        .filter(|total| *total > 0)
        .map(|total| (*downloaded as f64 / total as f64 * 100.0).floor() as u64);
    json!({
        "phase": "download",
        "percent": percent,
        "downloaded": *downloaded,
        "total": total,
        "error": null
    })
}

async fn run_install(
    app: AppHandle,
    tx: tokio::sync::mpsc::UnboundedSender<Bytes>,
) -> Result<(), String> {
    let updater = app
        .updater()
        .map_err(|error| format!("Güncelleme yapılandırması okunamadı: {error}"))?;
    let update = updater
        .check()
        .await
        .map_err(|error| format!("Güncelleme denetlenemedi: {error}"))?
        .ok_or_else(|| "Yeni sürüm yok.".to_string())?;
    // The feed is not signed by itself. Bind its version to the version the
    // artifact signature actually covers before downloading it.
    let feed = fetch_feed()
        .await
        .map_err(|error| format!("Güncelleme bilgisi doğrulanamadı: {error}"))?;
    verify_update_version_binding(&feed, target(), &update.version, &update.signature)
        .map_err(|error| format!("Güncelleme sürümü doğrulanamadı: {error}"))?;
    let mut downloaded = 0u64;
    #[cfg(target_os = "windows")]
    {
        let progress_tx = tx.clone();
        let finish_tx = tx.clone();
        let bytes = update
            .download(
                move |chunk, total| {
                    let event = download_progress(&mut downloaded, chunk, total);
                    send_event(&progress_tx, event);
                },
                move || {
                    send_event(&finish_tx, json!({
                        "phase": "install",
                        "percent": null,
                        "downloaded": null,
                        "total": null,
                        "error": null
                    }));
                },
            )
            .await
            .map_err(|error| format!("Güncelleme indirilemedi: {error}"))?;
        // The Windows installer exits this process as soon as it is launched,
        // so the terminal event has to be queued before install() is called.
        // Wait for the HTTP body to drain, then hand over to the installer.
        send_event(&tx, json!({
            "phase": "done",
            "percent": 100,
            "downloaded": null,
            "total": null,
            "error": null
        }));
        let _ = tx.closed().await;
        update
            .install(&bytes)
            .map_err(|error| format!("Güncelleme kurulamadı: {error}"))?;
        return Ok(());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let progress_tx = tx.clone();
        let finish_tx = tx.clone();
        update
            .download_and_install(
                move |chunk, total| {
                    let event = download_progress(&mut downloaded, chunk, total);
                    send_event(&progress_tx, event);
                },
                move || {
                    send_event(&finish_tx, json!({
                        "phase": "install",
                        "percent": null,
                        "downloaded": null,
                        "total": null,
                        "error": null
                    }));
                },
            )
            .await
            .map_err(|error| format!("Güncelleme kurulamadı: {error}"))?;
        Ok(())
    }
}

async fn install_response(app: AppHandle) -> Response<ResponseBody> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Bytes>();
    let app_task = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = run_install(app_task.clone(), tx.clone()).await;
        match &result {
            Ok(()) => send_event(&tx, json!({
                "phase": "done",
                "percent": 100,
                "downloaded": null,
                "total": null,
                "error": null
            })),
            Err(error) => send_event(&tx, json!({
                "phase": "error",
                "percent": null,
                "downloaded": null,
                "total": null,
                "error": error
            })),
        }
        #[cfg(not(target_os = "windows"))]
        {
            if result.is_ok() {
                // The response body owns the receiver. Wait until the client
                // has consumed the terminal event before replacing the process.
                let _ = tx.closed().await;
                app_task.restart();
            }
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|bytes| (Ok::<_, std::io::Error>(Frame::data(bytes)), rx))
    });
    let body = StreamBody::new(stream)
        .map_err(|error| Box::new(error) as crate::media::BodyError)
        .boxed_unsync();
    let mut response = Response::new(body);
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_production_identifier_can_use_the_production_feed() {
        assert!(identifier_is_production("com.cany38.turkify.desktop"));
        assert!(!identifier_is_production("com.cany38.turkify.desktop.beta"));
        assert!(!identifier_is_production("com.cany38.turkify.beta"));
        assert!(!identifier_is_production("com.example.other"));
    }

    #[test]
    fn update_target_follows_the_build_architecture() {
        let target = target();
        let expected_arch = match std::env::consts::ARCH {
            "x86" | "i686" => "i686",
            "arm" | "armv7" => "armv7",
            other => other,
        };
        assert!(
            target.ends_with(expected_arch),
            "update target {target} does not carry the build arch {expected_arch}"
        );
        #[cfg(target_os = "windows")]
        assert!(target.starts_with("windows-"));
        #[cfg(target_os = "linux")]
        assert!(target.starts_with("linux-"));
        #[cfg(target_os = "macos")]
        assert!(target.starts_with("darwin-"));
    }

    fn signature(version: Option<&str>) -> String {
        let comment = match version {
            Some(version) => format!("timestamp:1\tfile:app.zip\tversion:{version}"),
            None => "timestamp:1\tfile:app.zip".to_string(),
        };
        let text = format!(
            "untrusted comment: signature from tauri secret key\nAAAA\ntrusted comment: {comment}\nBBBB"
        );
        base64::engine::general_purpose::STANDARD.encode(text)
    }

    #[test]
    fn download_progress_is_cumulative() {
        let mut downloaded = 0u64;
        let first = download_progress(&mut downloaded, 100, Some(1000));
        assert_eq!(first["downloaded"], json!(100));
        assert_eq!(first["percent"], json!(10));
        let second = download_progress(&mut downloaded, 250, Some(1000));
        assert_eq!(second["downloaded"], json!(350));
        assert_eq!(second["percent"], json!(35));
    }

    #[test]
    fn signed_version_is_read_from_the_trusted_comment() {
        assert_eq!(
            signed_version_from_signature(&signature(Some("1.2.3"))).as_deref(),
            Some("1.2.3")
        );
        assert_eq!(signed_version_from_signature(&signature(None)), None);
        assert_eq!(signed_version_from_signature("not base64"), None);
    }

    #[test]
    fn feed_and_signature_versions_must_match_the_announced_release() {
        let sig = signature(Some("1.5.7"));
        let feed = json!({
            "version": "v1.5.7",
            "platforms": {"linux-x86_64": {"signature": sig}}
        });
        assert!(verify_update_version_binding(&feed, "linux-x86_64", "1.5.7", &sig).is_ok());

        let wrong_feed = json!({
            "version": "1.5.8",
            "platforms": {"linux-x86_64": {"signature": sig}}
        });
        assert!(verify_update_version_binding(
            &wrong_feed,
            "linux-x86_64",
            "1.5.7",
            &sig
        )
        .is_err());

        let legacy = signature(None);
        let legacy_feed = json!({
            "version": "1.5.7",
            "platforms": {"linux-x86_64": {"signature": legacy}}
        });
        assert!(verify_update_version_binding(
            &legacy_feed,
            "linux-x86_64",
            "1.5.7",
            &legacy
        )
        .is_err());
    }
}
