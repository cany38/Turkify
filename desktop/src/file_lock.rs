use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const STALE_AFTER_MS: u64 = 30_000;
const RETRY_DELAY: Duration = Duration::from_millis(25);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LockOwner {
    Node,
    Rust,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct LockRecord {
    pid: u32,
    owner: LockOwner,
    #[serde(rename = "acquiredAt")]
    acquired_at: u64,
    #[serde(default)]
    token: Option<String>,
    #[serde(default, rename = "processStart")]
    process_start: Option<u64>,
}

#[derive(Debug)]
pub struct FileLock {
    path: PathBuf,
    pid: u32,
    owner: LockOwner,
    acquired_at: u64,
    token: String,
    #[allow(dead_code)]
    process_start: u64,
    released: bool,
}

static PROCESS_START: OnceLock<u64> = OnceLock::new();

fn process_start() -> u64 {
    *PROCESS_START.get_or_init(millis)
}

fn valid_token(value: &str) -> bool {
    (16..=80).contains(&value.len())
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

fn record_token(record: &LockRecord) -> Option<&str> {
    record.token.as_deref().filter(|token| valid_token(token))
}

fn same_owner(record: &LockRecord, lock: &FileLock) -> bool {
    record.pid == lock.pid
        && record.owner == lock.owner
        && record.acquired_at == lock.acquired_at
        && record_token(record) == Some(lock.token.as_str())
}

fn claim_path(lock_path: &Path, key: &str) -> PathBuf {
    let mut name = lock_path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".reclaim-{key}"));
    lock_path.with_file_name(name)
}

fn observed_key(observed: &[u8], record: Option<&LockRecord>) -> String {
    if let Some(token) = record.and_then(record_token) {
        return token.to_string();
    }
    Sha256::digest(observed)
        .iter()
        .take(20)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

struct ClaimGuard(PathBuf);

impl Drop for ClaimGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn acquire_claim(lock_path: &Path, key: &str) -> Option<ClaimGuard> {
    let path = claim_path(lock_path, key);
    let mut file = match OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(file) => file,
        Err(_) => return None,
    };
    let record = LockRecord {
        pid: std::process::id(),
        owner: LockOwner::Rust,
        acquired_at: millis(),
        token: Some(uuid::Uuid::new_v4().to_string()),
        process_start: Some(process_start()),
    };
    let bytes = serde_json::to_vec(&record).ok()?;
    if file.write_all(&bytes).is_err() {
        let _ = fs::remove_file(&path);
        return None;
    }
    Some(ClaimGuard(path))
}

impl FileLock {
    #[allow(dead_code)]
    pub fn release(mut self) -> io::Result<()> {
        let result = self.release_inner();
        self.released = true;
        result
    }

    fn release_inner(&self) -> io::Result<()> {
        let Ok(observed) = fs::read(&self.path) else {
            return Ok(());
        };
        let Ok(record) = serde_json::from_slice::<LockRecord>(&observed) else {
            return Ok(());
        };
        if !same_owner(&record, self) {
            return Ok(());
        }
        let Some(_claim) = acquire_claim(&self.path, &self.token) else {
            return Ok(());
        };
        let Ok(current) = fs::read(&self.path) else {
            return Ok(());
        };
        if current != observed {
            return Ok(());
        }
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        if !self.released {
            let _ = self.release_inner();
        }
    }
}

fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn lock_path(target: &Path) -> io::Result<PathBuf> {
    let name = target
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Kilit hedefi dosya değil."))?;
    let mut name = name.to_os_string();
    name.push(".lock");
    Ok(target.with_file_name(name))
}

fn lock_is_stale(record: &LockRecord) -> bool {
    if crate::process_name_if_alive(record.pid).is_none() {
        return true;
    }
    if record.pid == std::process::id() {
        if let Some(start) = record.process_start {
            return start != process_start();
        }
    }
    false
}

fn reclaim_stale_lock(path: &Path) -> bool {
    let Ok(observed) = fs::read(path) else {
        return false;
    };
    let parsed = serde_json::from_slice::<LockRecord>(&observed).ok();
    let stale = match &parsed {
        Some(record) => lock_is_stale(record),
        None => fs::metadata(path)
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .map(|age| age > Duration::from_millis(STALE_AFTER_MS))
            .unwrap_or(false),
    };
    if !stale {
        return false;
    }
    let Some(_claim) = acquire_claim(path, &observed_key(&observed, parsed.as_ref())) else {
        return false;
    };
    let Ok(current) = fs::read(path) else {
        return false;
    };
    if current != observed {
        return false;
    }
    match fs::remove_file(path) {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

pub fn acquire_file_lock(
    target: &Path,
    owner: LockOwner,
    timeout: Duration,
) -> io::Result<FileLock> {
    let path = lock_path(target)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let started = Instant::now();
    loop {
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                let record = LockRecord {
                    pid: std::process::id(),
                    owner,
                    acquired_at: millis(),
                    token: Some(uuid::Uuid::new_v4().to_string()),
                    process_start: Some(process_start()),
                };
                let bytes = serde_json::to_vec(&record)
                    .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
                if let Err(error) = file.write_all(&bytes).and_then(|_| file.sync_all()) {
                    let _ = fs::remove_file(&path);
                    return Err(error);
                }
                return Ok(FileLock {
                    path,
                    pid: record.pid,
                    owner,
                    acquired_at: record.acquired_at,
                    token: record.token.unwrap_or_default(),
                    process_start: record.process_start.unwrap_or_else(process_start),
                    released: false,
                });
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::AlreadyExists | io::ErrorKind::PermissionDenied
                ) =>
            {
                if reclaim_stale_lock(&path) {
                    continue;
                }
                if started.elapsed() >= timeout {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        format!("Dosya kilidi alınamadı: {}", path.display()),
                    ));
                }
                std::thread::sleep(RETRY_DELAY);
            }
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    fn root(name: &str) -> PathBuf {
        let root = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("file-lock-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn millis() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    }

    fn write_lock(path: &Path, pid: u32, acquired_at: u64) {
        let value = serde_json::json!({"pid": pid, "owner": "node", "acquiredAt": acquired_at});
        fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
    }

    fn write_lock_with_token(path: &Path, pid: u32, acquired_at: u64, token: &str) {
        fs::write(
            path,
            format!(
                r#"{{"pid":{pid},"owner":"node","acquiredAt":{acquired_at},"token":"{token}"}}"#
            ),
        )
        .unwrap();
    }

    #[test]
    fn a_live_fresh_lock_is_not_stolen_or_released_by_someone_else() {
        let root = root("owner");
        let target = root.join("library.json");
        let path = root.join("library.json.lock");
        let guard = acquire_file_lock(&target, LockOwner::Rust, Duration::from_millis(50)).unwrap();
        assert!(path.is_file());
        assert!(acquire_file_lock(&target, LockOwner::Node, Duration::from_millis(50)).is_err());
        write_lock(&path, 123, millis());
        guard.release().unwrap();
        assert!(path.is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_live_old_lock_is_not_stolen() {
        let root = root("live-old");
        let target = root.join("library.json");
        let path = root.join("library.json.lock");
        let token = uuid::Uuid::new_v4().to_string();
        write_lock_with_token(&path, std::process::id(), millis() - 31_000, &token);
        assert!(acquire_file_lock(&target, LockOwner::Rust, Duration::from_millis(80)).is_err());
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains(&token));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stale_and_dead_locks_are_reclaimed() {
        let root = root("stale");
        let target = root.join("library.json");
        let path = root.join("library.json.lock");
        write_lock(&path, u32::MAX, millis() - 31_000);
        let guard =
            acquire_file_lock(&target, LockOwner::Rust, Duration::from_millis(100)).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains(r#""owner":"rust""#));
        assert!(text.contains(r#""token":""#));
        guard.release().unwrap();
        write_lock(&path, u32::MAX, millis());
        let guard =
            acquire_file_lock(&target, LockOwner::Rust, Duration::from_millis(100)).unwrap();
        guard.release().unwrap();
        assert!(!path.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn release_of_an_old_lock_does_not_remove_a_new_generation() {
        let root = root("generation");
        let target = root.join("library.json");
        let path = root.join("library.json.lock");
        let guard = acquire_file_lock(&target, LockOwner::Rust, Duration::from_millis(50)).unwrap();
        let token = uuid::Uuid::new_v4().to_string();
        write_lock_with_token(&path, std::process::id(), millis(), &token);
        guard.release().unwrap();
        assert!(fs::read_to_string(&path).unwrap().contains(&token));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn acquisition_retries_until_the_owner_releases() {
        let root = root("retry");
        let target = root.join("library.json");
        let path = root.join("library.json.lock");
        let guard = acquire_file_lock(&target, LockOwner::Rust, Duration::from_millis(50)).unwrap();
        let waiter = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            guard.release().unwrap();
        });
        let started = Instant::now();
        let guard = acquire_file_lock(&target, LockOwner::Node, Duration::from_secs(2)).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(100));
        waiter.join().unwrap();
        guard.release().unwrap();
        assert!(!path.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_read_modify_write_does_not_lose_updates() {
        let root = root("concurrent");
        let target = root.join("counter.json");
        fs::write(&target, "0").unwrap();
        let mut workers = Vec::new();
        for _ in 0..10 {
            let target = target.clone();
            workers.push(std::thread::spawn(move || {
                for _ in 0..25 {
                    let guard = acquire_file_lock(&target, LockOwner::Rust, Duration::from_secs(30))
                        .unwrap();
                    let value: u32 = fs::read_to_string(&target).unwrap().parse().unwrap();
                    fs::write(&target, (value + 1).to_string()).unwrap();
                    guard.release().unwrap();
                }
            }));
        }
        for worker in workers {
            worker.join().unwrap();
        }
        assert_eq!(fs::read_to_string(&target).unwrap(), "250");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore]
    fn external_node_rust_concurrency() {
        let target = std::env::var_os("TURKIFY_CONCURRENCY_TARGET")
            .map(PathBuf::from)
            .expect("TURKIFY_CONCURRENCY_TARGET");
        let ready = std::env::var_os("TURKIFY_CONCURRENCY_RUST_READY")
            .map(PathBuf::from)
            .expect("TURKIFY_CONCURRENCY_RUST_READY");
        let go = std::env::var_os("TURKIFY_CONCURRENCY_GO")
            .map(PathBuf::from)
            .expect("TURKIFY_CONCURRENCY_GO");
        fs::write(&target, "0").unwrap();
        fs::write(&ready, "ready").unwrap();
        let started = Instant::now();
        while !go.exists() {
            assert!(
                started.elapsed() < Duration::from_secs(60),
                "start gate timeout"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
        for _ in 0..50 {
            let guard =
                acquire_file_lock(&target, LockOwner::Rust, Duration::from_secs(10)).unwrap();
            let value: u32 = fs::read_to_string(&target).unwrap().parse().unwrap();
            fs::write(&target, (value + 1).to_string()).unwrap();
            guard.release().unwrap();
        }
    }
}
