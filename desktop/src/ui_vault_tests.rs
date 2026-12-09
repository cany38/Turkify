use std::fs;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use http_body_util::BodyExt;

use crate::ui_crypto::{CHECK_AAD, CHECK_PLAIN};
use crate::ui_vault::UiVault;

const KEY: [u8; 32] = [7u8; 32];

fn seal(key: &[u8; 32], plain: &[u8], aad: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let nonce = [3u8; 12];
    let cipher = Aes256Gcm::new_from_slice(key).unwrap();
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce), Payload { msg: plain, aad })
        .unwrap();
    (nonce.to_vec(), ciphertext)
}

fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
    let header = serde_json::json!({
        "version": "1.1.0",
        "files": files.iter().map(|(name, bytes)| serde_json::json!({"path": name, "size": bytes.len()})).collect::<Vec<_>>()
    });
    let header = serde_json::to_vec(&header).unwrap();
    let mut output = Vec::new();
    output.extend_from_slice(b"TURKIFYUI1");
    output.extend_from_slice(&(header.len() as u32).to_be_bytes());
    output.extend_from_slice(&header);
    for (_, bytes) in files {
        output.extend_from_slice(bytes);
    }
    output
}

fn fixture(root: &Path, corrupt: bool) -> PathBuf {
    let app = root.join("app");
    let dist = app.join("dist-desktop");
    let data = root.join("data");
    fs::create_dir_all(&dist).unwrap();
    fs::create_dir_all(&data).unwrap();
    fs::write(dist.join("index.html"), b"<html>loader</html>").unwrap();
    let (check_nonce, check_cipher) = seal(&KEY, CHECK_PLAIN, CHECK_AAD);
    let (nonce, ciphertext) = seal(
        &KEY,
        &archive(&[
            ("index.html", b"<html>app</html>"),
            ("assets/app.js", b"console.log(1)"),
        ]),
        b"turkify-ui-archive-v1",
    );
    fs::write(dist.join("ui.enc"), [nonce, ciphertext].concat()).unwrap();
    let manifest = serde_json::json!({
        "format": 1,
        "version": "1.1.0",
        "saltEncBase64": B64.encode([1u8; 16]),
        "iterations": 600000,
        "checkNonceBase64": B64.encode(check_nonce),
        "checkCipherBase64": B64.encode(check_cipher)
    });
    fs::write(dist.join("ui.manifest.json"), manifest.to_string()).unwrap();
    if corrupt {
        fs::write(dist.join("ui.enc"), b"broken").unwrap();
    }
    data
}

fn temp(name: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!("turkify-r10-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).unwrap();
    root
}

#[tokio::test]
async fn loader_stays_locked_until_the_check_key_is_given() {
    let root = temp("locked");
    let data = fixture(&root, false);
    let vault = UiVault::new(&root.join("app"), &data);
    assert!(vault.status()["locked"].as_bool().unwrap());
    assert_eq!(
        vault
            .serve("/", false)
            .unwrap()
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .as_ref(),
        b"<html>loader</html>"
    );
    assert!(vault.serve("/assets/app.js", false).is_none());
    assert_eq!(vault.unlock("wrong").unwrap_err().0, 401);
    vault.unlock(&B64.encode(KEY)).unwrap();
    assert!(!vault.status()["locked"].as_bool().unwrap());
    assert_eq!(
        vault
            .serve("/", false)
            .unwrap()
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .as_ref(),
        b"<html>app</html>"
    );
    assert!(vault.serve("/assets/app.js", false).is_some());
}

#[tokio::test]
async fn a_stored_key_opens_the_next_start_without_the_password() {
    let root = temp("stored");
    let data = fixture(&root, false);
    let vault = UiVault::new(&root.join("app"), &data);
    vault.unlock(&B64.encode(KEY)).unwrap();
    let reopened = UiVault::new(&root.join("app"), &data);
    assert!(!reopened.status()["locked"].as_bool().unwrap());
    assert!(reopened.serve("/", false).is_some());
}

#[tokio::test]
async fn broken_archive_reports_an_error_and_never_falls_back_to_plain_ui() {
    let root = temp("broken");
    let data = fixture(&root, false);
    let vault = UiVault::new(&root.join("app"), &data);
    vault.unlock(&B64.encode(KEY)).unwrap();
    fs::write(root.join("app/dist-desktop/ui.enc"), b"broken").unwrap();
    let reopened = UiVault::new(&root.join("app"), &data);
    assert!(reopened.status()["locked"].as_bool().unwrap());
    assert!(reopened.status()["error"]
        .as_str()
        .unwrap()
        .contains("paket"));
    assert_eq!(reopened.unlock(&B64.encode(KEY)).unwrap_err().0, 500);
    assert!(reopened.serve("/assets/app.js", false).is_none());
}
