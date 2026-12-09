use std::path::Path;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Method, Request, Response, StatusCode};
use serde_json::json;
use tauri::AppHandle;

use crate::download_api::DownloadShared;
use crate::instagram::{fetch_cover, lookup_track};
use crate::media::ResponseBody;
use crate::settings_api::json_response;

fn query_value(request: &Request<Incoming>, name: &str) -> String {
    request
        .uri()
        .query()
        .map(|query| {
            url::form_urlencoded::parse(query.as_bytes())
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.into_owned())
                .unwrap_or_default()
        })
        .unwrap_or_default()
}

fn binary_response(
    status: StatusCode,
    content_type: &str,
    bytes: Vec<u8>,
) -> Response<ResponseBody> {
    let mut response = Response::new(
        Full::new(Bytes::from(bytes))
            .map_err(|never| match never {})
            .boxed_unsync(),
    );
    *response.status_mut() = status;
    if let Ok(value) = http::HeaderValue::from_str(content_type) {
        response
            .headers_mut()
            .insert(http::header::CONTENT_TYPE, value);
    }
    response.headers_mut().insert(
        http::header::CACHE_CONTROL,
        http::HeaderValue::from_static("public, max-age=86400"),
    );
    response
}

pub async fn handle_instagram_request(
    request: Request<Incoming>,
    app: &AppHandle,
    shared: &Arc<DownloadShared>,
    root: &Path,
) -> Option<Response<ResponseBody>> {
    if request.method() != Method::GET {
        return None;
    }
    match request.uri().path() {
        "/api/instagram/link" => {
            let raw = query_value(&request, "url");
            let response = match crate::instagram::parse_instagram_url(&raw) {
                None => json_response(
                    StatusCode::BAD_REQUEST,
                    json!({"error": "Geçerli bir Instagram bağlantısı yapıştır.", "code": "INVALID_URL"}),
                    true,
                ),
                Some(_) => match lookup_track(app, &shared.coordinator, &shared.python_cache, root, &raw).await {
                    Ok(track) => json_response(StatusCode::OK, json!({ "track": track }), true),
                    Err(error) => json_response(
                        StatusCode::BAD_GATEWAY,
                        json!({ "error": error, "code": "FETCH_FAILED" }),
                        true,
                    ),
                },
            };
            Some(response)
        }
        "/api/instagram/cover" => {
            let raw = query_value(&request, "url");
            let response = match fetch_cover(&raw).await {
                Ok((bytes, content_type)) => binary_response(StatusCode::OK, &content_type, bytes),
                Err(error) => {
                    json_response(StatusCode::BAD_GATEWAY, json!({ "error": error }), true)
                }
            };
            Some(response)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn instagram_routes_are_covered_by_the_proxy_allowlist() {
        assert!(crate::proxy::needs_same_origin_gate("/api/instagram/link"));
        assert!(crate::proxy::known_api_path("/api/instagram/link"));
        assert!(crate::proxy::known_api_path("/api/instagram/cover"));
    }
}
