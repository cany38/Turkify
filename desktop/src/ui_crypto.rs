use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::Path;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::Deserialize;

pub const CHECK_AAD: &[u8] = b"turkify-ui-check-v1";
pub const ARCHIVE_AAD: &[u8] = b"turkify-ui-archive-v1";
pub const CHECK_PLAIN: &[u8] = b"turkify-ui-check-v1";
const MAGIC: &[u8; 10] = b"TURKIFYUI1";

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format: u32,
    pub version: String,
    pub salt_enc_base64: String,
    pub iterations: u32,
    pub check_nonce_base64: String,
    pub check_cipher_base64: String,
}

impl Manifest {
    pub fn salt(&self) -> &str {
        &self.salt_enc_base64
    }
}

pub fn parse_manifest(path: &Path) -> Result<Manifest, String> {
    let text = fs::read_to_string(path)
        .map_err(|error| format!("Şifreli arayüz bildirisi okunamadı: {error}"))?;
    let manifest: Manifest = serde_json::from_str(&text)
        .map_err(|error| format!("Şifreli arayüz bildirisi bozuk: {error}"))?;
    if manifest.format != 1 || manifest.iterations < 100_000 || manifest.salt().is_empty() {
        return Err("Şifreli arayüz bildirisi geçersiz.".to_string());
    }
    Ok(manifest)
}

fn cipher(key: &[u8; 32]) -> Result<Aes256Gcm, String> {
    Aes256Gcm::new_from_slice(key).map_err(|_| "Arayüz anahtarı geçersiz.".to_string())
}

pub fn key_from_base64(value: &str) -> Option<[u8; 32]> {
    let bytes = B64.decode(value.trim()).ok()?;
    if bytes.len() != 32 {
        return None;
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&bytes);
    Some(key)
}

pub fn verify_check(manifest: &Manifest, key: &[u8; 32]) -> bool {
    let nonce = B64.decode(&manifest.check_nonce_base64).ok();
    let ciphertext = B64.decode(&manifest.check_cipher_base64).ok();
    let (Some(nonce), Some(ciphertext)) = (nonce, ciphertext) else {
        return false;
    };
    if nonce.len() != 12 {
        return false;
    }
    let Ok(cipher) = cipher(key) else {
        return false;
    };
    match cipher.decrypt(
        Nonce::from_slice(&nonce),
        Payload {
            msg: &ciphertext,
            aad: CHECK_AAD,
        },
    ) {
        Ok(plain) => plain == CHECK_PLAIN,
        Err(_) => false,
    }
}

pub fn decrypt_archive(path: &Path, key: &[u8; 32]) -> Result<HashMap<String, Vec<u8>>, String> {
    let data =
        fs::read(path).map_err(|error| format!("Şifreli arayüz paketi okunamadı: {error}"))?;
    if data.len() < 12 + 16 {
        return Err("Şifreli arayüz paketi bozuk.".to_string());
    }
    let (nonce, ciphertext) = data.split_at(12);
    let cipher = cipher(key)?;
    let plain = cipher
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad: ARCHIVE_AAD,
            },
        )
        .map_err(|_| "Şifreli arayüz paketi açılamadı; anahtar uymuyor.".to_string())?;
    parse_archive(&plain)
}

fn parse_archive(plain: &[u8]) -> Result<HashMap<String, Vec<u8>>, String> {
    if plain.len() < 14 || &plain[..10] != MAGIC {
        return Err("Şifreli arayüz paketi biçimi geçersiz.".to_string());
    }
    let header_len = u32::from_be_bytes([plain[10], plain[11], plain[12], plain[13]]) as usize;
    let header_end = 14usize
        .checked_add(header_len)
        .ok_or_else(|| "Arayüz paketi başlığı geçersiz.".to_string())?;
    if header_end > plain.len() {
        return Err("Arayüz paketi başlığı kesik.".to_string());
    }
    let header: serde_json::Value = serde_json::from_slice(&plain[14..header_end])
        .map_err(|error| format!("Arayüz paketi başlığı bozuk: {error}"))?;
    let entries = header
        .get("files")
        .and_then(|value| value.as_array())
        .ok_or_else(|| "Arayüz paketinde dosya listesi yok.".to_string())?;
    let mut files = HashMap::new();
    let mut offset = header_end;
    for entry in entries {
        let name = entry
            .get("path")
            .and_then(|value| value.as_str())
            .ok_or_else(|| "Arayüz paketinde dosya adı yok.".to_string())?;
        let size = entry
            .get("size")
            .and_then(|value| value.as_u64())
            .ok_or_else(|| "Arayüz paketinde dosya boyu yok.".to_string())?
            as usize;
        if name.is_empty()
            || name.contains('\\')
            || name.starts_with('/')
            || name.split('/').any(|part| part == ".." || part.is_empty())
        {
            return Err("Arayüz paketinde güvensiz dosya adı var.".to_string());
        }
        let end = offset
            .checked_add(size)
            .ok_or_else(|| "Arayüz paketi boyu geçersiz.".to_string())?;
        if end > plain.len() {
            return Err("Arayüz paketi kesik.".to_string());
        }
        files.insert(name.to_string(), plain[offset..end].to_vec());
        offset = end;
    }
    if offset != plain.len() {
        return Err("Arayüz paketinde artık veri var.".to_string());
    }
    Ok(files)
}

pub fn key_file(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("ui-key.bin")
}

#[cfg(windows)]
pub fn protect_key(key: &[u8]) -> io::Result<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: key.len() as u32,
        pbData: key.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(output.pbData as *mut core::ffi::c_void);
    }
    Ok(bytes)
}

#[cfg(windows)]
pub fn unprotect_key(value: &[u8]) -> io::Result<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: value.len() as u32,
        pbData: value.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    unsafe {
        LocalFree(output.pbData as *mut core::ffi::c_void);
    }
    Ok(bytes)
}

#[cfg(unix)]
pub fn protect_key(key: &[u8]) -> io::Result<Vec<u8>> {
    Ok(key.to_vec())
}

#[cfg(unix)]
pub fn unprotect_key(value: &[u8]) -> io::Result<Vec<u8>> {
    Ok(value.to_vec())
}

pub fn write_key(path: &Path, key: &[u8; 32]) -> io::Result<()> {
    let protected = protect_key(key)?;
    let temp = path.with_extension("tmp");
    fs::write(&temp, protected)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&temp, fs::Permissions::from_mode(0o600))?;
    }
    fs::rename(temp, path)
}
