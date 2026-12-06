use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, RwLock};

use bytes::Bytes;
use http::header::HeaderValue;
use http::{HeaderMap, StatusCode};
use http_body_util::{BodyExt, Full};
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};

use crate::media::ResponseBody;
use crate::ui_crypto::{
    decrypt_archive, key_file, key_from_base64, parse_manifest, unprotect_key, verify_check,
    write_key, Manifest,
};

const MISSING_LOADER: &[u8] = b"<!doctype html><meta charset=utf-8><title>Turkify</title><p style=\"background:#121212;color:#ffb4bc;font:16px sans-serif;padding:24px\">Arayuz yukleyicisi bulunamadi.</p>";

pub struct UiVault {
    key_path: PathBuf,
    archive_path: PathBuf,
    loader: Vec<u8>,
    manifest: Option<Manifest>,
    error: Option<String>,
    key: Mutex<Option<[u8; 32]>>,
    files: RwLock<Option<HashMap<String, Vec<u8>>>>,
}

impl UiVault {
    pub fn new(app_dir: &Path, data_dir: &Path) -> Self {
        let dist = app_dir.join("dist-desktop");
        let loader = fs::read(dist.join("index.html")).unwrap_or_else(|_| MISSING_LOADER.to_vec());
        let archive_path = dist.join("ui.enc");
        let mut vault = Self {
            key_path: key_file(data_dir),
            archive_path,
            loader,
            manifest: None,
            error: None,
            key: Mutex::new(None),
            files: RwLock::new(None),
        };
        match parse_manifest(&dist.join("ui.manifest.json")) {
            Ok(manifest) => {
                vault.manifest = Some(manifest);
                vault.load_stored_key();
            }
            Err(error) => vault.error = Some(error),
        }
        vault
    }

    fn load_stored_key(&mut self) {
        let Ok(bytes) = fs::read(&self.key_path) else { return };
        let Ok(raw) = unprotect_key(&bytes) else { return };
        if raw.len() != 32 { return; }
        let mut key = [0u8; 32];
        key.copy_from_slice(&raw);
        let Some(manifest) = self.manifest.as_ref() else { return };
        if !verify_check(manifest, &key) { return; }
        match decrypt_archive(&self.archive_path, &key) {
            Ok(files) => {
                *self.key.lock().unwrap() = Some(key);
                *self.files.write().unwrap() = Some(files);
            }
            Err(error) => self.error = Some(error),
        }
    }

    pub fn status(&self) -> Value {
        let files = self.files.read().unwrap();
        let locked = files.is_none();
        let Some(manifest) = self.manifest.as_ref() else {
            return json!({ "locked": true, "error": self.error.clone().unwrap_or_else(|| "Şifreli arayüz paketi bulunamadı.".to_string()) });
        };
        let mut value = json!({
            "locked": locked,
            "version": manifest.version,
            "saltEncBase64": manifest.salt(),
            "iterations": manifest.iterations,
            "checkNonceBase64": manifest.check_nonce_base64,
            "checkCipherBase64": manifest.check_cipher_base64,
        });
        if let Some(error) = &self.error {
            value["error"] = Value::String(error.clone());
        }
        value
    }

    pub fn unlock(&self, key_base64: &str) -> Result<(), (u16, String)> {
        if self.files.read().unwrap().is_some() {
            return Ok(());
        }
        let manifest = self.manifest.as_ref().ok_or_else(|| {
            (500, self.error.clone().unwrap_or_else(|| "Şifreli arayüz paketi bulunamadı.".to_string()))
        })?;
        let key = key_from_base64(key_base64)
            .ok_or_else(|| (401, "Şifre yanlış.".to_string()))?;
        if !verify_check(manifest, &key) {
            return Err((401, "Şifre yanlış.".to_string()));
        }
        let files = decrypt_archive(&self.archive_path, &key)
            .map_err(|error| (500, error))?;
        if let Some(parent) = self.key_path.parent() {
            fs::create_dir_all(parent).map_err(|error| (500, format!("Anahtar klasörü açılamadı: {error}")))?;
        }
        write_key(&self.key_path, &key)
            .map_err(|error| (500, format!("Anahtar bu cihaza kaydedilemedi: {error}")))?;
        *self.key.lock().unwrap() = Some(key);
        *self.files.write().unwrap() = Some(files);
        Ok(())
    }

    pub fn serve(&self, request_path: &str, head: bool) -> Option<http::Response<ResponseBody>> {
        let files = self.files.read().unwrap();
        let Some(files) = files.as_ref() else {
            if request_path == "/" { return Some(self.loader_response(head)); }
            return None;
        };
        let relative = if request_path == "/" {
            "index.html"
        } else {
            request_path.strip_prefix('/')?
        };
        let decoded = percent_decode_str(relative).decode_utf8().ok()?;
        if decoded.contains('\\')
            || Path::new(decoded.as_ref()).components().any(|component| {
                !matches!(component, Component::Normal(_) | Component::CurDir)
            })
        {
            return None;
        }
        let bytes = files.get(decoded.as_ref())?;
        let cache = if decoded == "index.html" || decoded == "sw.js" {
            "no-cache"
        } else {
            "public, max-age=31536000, immutable"
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static(content_type(decoded.as_ref())),
        );
        headers.insert(http::header::CACHE_CONTROL, HeaderValue::from_static(cache));
        headers.insert(
            http::header::CONTENT_LENGTH,
            HeaderValue::from_str(&bytes.len().to_string()).ok()?,
        );
        frame_policy(&mut headers);
        let body = if head {
            Full::new(Bytes::new()).map_err(|never| match never {}).boxed_unsync()
        } else {
            Full::new(Bytes::copy_from_slice(bytes)).map_err(|never| match never {}).boxed_unsync()
        };
        let mut response = http::Response::new(body);
        *response.status_mut() = StatusCode::OK;
        *response.headers_mut() = headers;
        Some(response)
    }

    fn loader_response(&self, head: bool) -> http::Response<ResponseBody> {
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        headers.insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(
            http::header::CONTENT_LENGTH,
            HeaderValue::from_str(&self.loader.len().to_string()).unwrap(),
        );
        frame_policy(&mut headers);
        let body = if head {
            Full::new(Bytes::new()).map_err(|never| match never {}).boxed_unsync()
        } else {
            Full::new(Bytes::from(self.loader.clone())).map_err(|never| match never {}).boxed_unsync()
        };
        let mut response = http::Response::new(body);
        *response.status_mut() = StatusCode::OK;
        *response.headers_mut() = headers;
        response
    }
}

fn frame_policy(headers: &mut HeaderMap) {
    headers.insert(
        "Content-Security-Policy",
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    headers.insert("X-Frame-Options", HeaderValue::from_static("DENY"));
}

fn content_type(path: &str) -> &'static str {
    match Path::new(path).extension().and_then(|value| value.to_str()).unwrap_or_default() {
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
