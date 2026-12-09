use std::path::{Component, Path};

use bytes::Bytes;
use futures_util::StreamExt;
use http::header::HeaderValue;
use http::{HeaderMap, StatusCode};
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use percent_encoding::percent_decode_str;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::media::{BodyError, ResponseBody};

fn content_type(path: &str) -> &'static str {
    match Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
    {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

pub async fn serve_static(
    app_dir: &Path,
    request_path: &str,
    head: bool,
) -> Option<http::Response<ResponseBody>> {
    let (base, relative) = if request_path == "/" {
        (app_dir.join("app").join("dist-desktop"), "index.html")
    } else if request_path.starts_with("/assets/") {
        (
            app_dir.join("app").join("dist-desktop"),
            request_path.strip_prefix('/')?,
        )
    } else {
        (
            app_dir.join("app").join("public"),
            request_path.strip_prefix('/')?,
        )
    };
    let decoded = percent_decode_str(relative).decode_utf8().ok()?;
    if decoded.contains('\\') {
        return None;
    }
    if Path::new(decoded.as_ref())
        .components()
        .any(|component| !matches!(component, Component::Normal(_) | Component::CurDir))
    {
        return None;
    }
    let path = base.join(decoded.as_ref());
    let metadata = tokio::fs::metadata(&path).await.ok()?;
    if !metadata.is_file() {
        return None;
    }
    let length = metadata.len();
    let is_index = relative == "index.html";
    let cache_control = if is_index || relative == "sw.js" {
        "no-cache"
    } else {
        "public, max-age=31536000, immutable"
    };
    let content_type = content_type(relative);
    let mut headers = HeaderMap::new();
    headers.insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static(content_type),
    );
    headers.insert(
        http::header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    let content_length = length.to_string();
    headers.insert(
        http::header::CONTENT_LENGTH,
        HeaderValue::from_str(&content_length).ok()?,
    );
    let body = if head {
        Full::new(Bytes::new())
            .map_err(|never| match never {})
            .boxed_unsync()
    } else {
        let mut file = tokio::fs::File::open(&path).await.ok()?;
        file.seek(std::io::SeekFrom::Start(0)).await.ok()?;
        StreamBody::new(
            tokio_util::io::ReaderStream::new(file.take(length)).map(|chunk| {
                chunk
                    .map(Frame::data)
                    .map_err(|error| Box::new(error) as BodyError)
            }),
        )
        .boxed_unsync()
    };
    let mut response = http::Response::new(body);
    *response.status_mut() = StatusCode::OK;
    *response.headers_mut() = headers;
    Some(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn serves_index_from_the_application_desktop_bundle() {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("static-root-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let bundle = root.join("app").join("dist-desktop");
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::write(bundle.join("index.html"), "<html>turkify</html>").unwrap();

        let response = serve_static(&root, "/", false)
            .await
            .expect("index.html must be served without Next");
        assert_eq!(response.status(), StatusCode::OK);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(body.as_ref(), b"<html>turkify</html>");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn serves_a_public_service_worker_without_next() {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("static-public-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let public = root.join("app").join("public");
        std::fs::create_dir_all(&public).unwrap();
        std::fs::write(
            public.join("sw.js"),
            "self.addEventListener('fetch',()=>{})",
        )
        .unwrap();

        let response = serve_static(&root, "/sw.js", false)
            .await
            .expect("public service worker must be served");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(http::header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-cache")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn head_reports_the_get_length_without_a_body() {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("static-head-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let bundle = root.join("app").join("dist-desktop");
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::write(bundle.join("index.html"), b"12345").unwrap();

        let response = serve_static(&root, "/", true).await.unwrap();
        assert_eq!(
            response
                .headers()
                .get(http::header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok()),
            Some("5")
        );
        let body = response.into_body().collect().await.unwrap().to_bytes();
        assert!(body.is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
}
