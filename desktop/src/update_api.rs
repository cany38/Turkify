use std::time::Duration;

use bytes::Bytes;
use http::{header::HeaderValue, Method, Response, StatusCode};
use http_body_util::{BodyExt, Full};
use serde_json::json;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

use crate::media::ResponseBody;
use crate::update_feed::{status_from_feed, UPDATER_ENDPOINT};

fn target() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        return "windows-x86_64";
    }
    #[cfg(target_os = "linux")]
    {
        return "linux-x86_64";
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        return "darwin-aarch64";
    }
    #[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
    {
        return "darwin-x86_64";
    }
    #[allow(unreachable_code)]
    "unknown"
}

#[cfg(target_os = "linux")]
fn platform_supported() -> bool {
    std::env::var_os("APPIMAGE").is_some()
}

#[cfg(not(target_os = "linux"))]
fn platform_supported() -> bool {
    true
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
    let supported = platform_supported();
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

async fn install_response(app: AppHandle) -> Response<ResponseBody> {
    let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let progress_events = events.clone();
    let result = async {
        let updater = app
            .updater()
            .map_err(|error| format!("Güncelleme yapılandırması okunamadı: {error}"))?;
        let update = updater
            .check()
            .await
            .map_err(|error| format!("Güncelleme denetlenemedi: {error}"))?
            .ok_or_else(|| "Yeni sürüm yok.".to_string())?;
        update
            .download_and_install(
                move |chunk, total| {
                    let percent = total
                        .filter(|total| *total > 0)
                        .map(|total| (chunk as f64 / total as f64 * 100.0).floor() as u64);
                    let line = json!({
                        "phase": "download",
                        "percent": percent,
                        "downloaded": chunk,
                        "total": total,
                        "error": null
                    })
                    .to_string()
                        + "\n";
                    if let Ok(mut list) = progress_events.lock() {
                        list.push(line);
                    }
                },
                || {},
            )
            .await
            .map_err(|error| format!("Güncelleme kurulamadı: {error}"))?;
        Ok::<(), String>(())
    }
    .await;
    let mut lines = events.lock().map(|list| list.clone()).unwrap_or_default();
    let failed = result.is_err();
    lines.push(match result {
        Ok(()) => json!({
            "phase": "done",
            "percent": 100,
            "downloaded": null,
            "total": null,
            "error": null
        })
        .to_string(),
        Err(error) => json!({
            "phase": "error",
            "percent": null,
            "downloaded": null,
            "total": null,
            "error": error
        })
        .to_string(),
    });
    let body = lines.into_iter().map(|line| line + "\n").collect::<String>();
    let mut response = Response::new(
        Full::new(Bytes::from(body))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    #[cfg(not(target_os = "windows"))]
    {
        // The install finished in place; restart into the new binary.
        if !failed {
            app.restart();
        }
    }
    #[cfg(target_os = "windows")]
    let _ = failed;
    response
}
