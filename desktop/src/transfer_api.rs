use std::path::Path;
use std::sync::Arc;

use http_body_util::BodyExt;
use hyper::{Request, Response, StatusCode};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::download_api::{error, host_only_rejection, response};
use crate::media::ResponseBody;
use crate::settings_api::{normalize_device_url, read_devices};
use crate::transfer_run::start_transfer;
use crate::transfer_state::TransferState;

fn no_store(mut response: Response<ResponseBody>) -> Response<ResponseBody> {
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    response
}

pub async fn handle_transfer_request(
    request: Request<hyper::body::Incoming>,
    _app: &AppHandle,
    state: &Arc<TransferState>,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    if request.uri().path() != "/api/transfer" {
        return None;
    }
    if request.method() == hyper::Method::GET {
        return Some(no_store(response(
            StatusCode::OK,
            json!({"job":state.latest()}),
        )));
    }
    if request.method() != hyper::Method::POST {
        return None;
    }
    if let Some(rejection) = host_only_rejection(&request) {
        return Some(rejection);
    }
    let Ok(bytes) = request
        .into_body()
        .collect()
        .await
        .map(|body| body.to_bytes())
    else {
        return Some(error(StatusCode::BAD_REQUEST, "Gecersiz istek govdesi."));
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return Some(error(StatusCode::BAD_REQUEST, "Gecersiz istek govdesi."));
    };
    let empty = serde_json::Map::new();
    let record = body.as_object().unwrap_or(&empty);
    if record.get("cancel").and_then(Value::as_bool) == Some(true) {
        if let Some(running) = state.running() {
            state.cancel(&running.id);
            return Some(no_store(response(StatusCode::OK, json!({"job":running}))));
        }
        return Some(no_store(response(StatusCode::OK, json!({"job":null}))));
    }
    let raw_url = record
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let normalized = normalize_device_url(raw_url);
    let device_id = record
        .get("deviceId")
        .and_then(Value::as_str)
        .or_else(|| record.get("id").and_then(Value::as_str))
        .unwrap_or_default();
    let devices = match read_devices(root) {
        Ok(devices) => devices,
        Err(_) => {
            return Some(error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Cihaz listede yok.",
            ))
        }
    };
    let device = devices
        .devices
        .iter()
        .find(|device| {
            (!device_id.is_empty() && device.id == device_id)
                || normalized
                    .as_ref()
                    .is_some_and(|url| normalize_device_url(&device.url).as_ref() == Some(url))
                || device.url == raw_url
        })
        .cloned();
    let target = device
        .as_ref()
        .map(|device| device.url.clone())
        .or(normalized)
        .unwrap_or_else(|| raw_url.to_string());
    let Some(id) = state.reserve(target) else {
        return Some(no_store(response(
            StatusCode::OK,
            json!({"job":state.running()}),
        )));
    };
    let Some(device) = device else {
        let message = "Cihaz listede yok.";
        state.release(&id, Some(message.into()));
        return Some(no_store(response(
            StatusCode::BAD_REQUEST,
            json!({"error":message,"job":state.jobs.lock().unwrap().get(&id).cloned()}),
        )));
    };
    let Some(token) = device.token else {
        let message = "Bu cihazin eslesme anahtari yok. Cihazi eslesme adresiyle yeniden ekle.";
        state.release(&id, Some(message.into()));
        return Some(no_store(response(
            StatusCode::BAD_REQUEST,
            json!({"error":message,"job":state.jobs.lock().unwrap().get(&id).cloned()}),
        )));
    };
    start_transfer(
        state,
        id.clone(),
        device.url,
        Some(token),
        crate::media::musics_dir(root),
    );
    let job = state.jobs.lock().unwrap().get(&id).cloned();
    Some(no_store(response(StatusCode::OK, json!({"job":job}))))
}
