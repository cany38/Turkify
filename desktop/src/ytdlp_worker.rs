use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::AppHandle;
#[cfg(windows)]
use tauri::Manager;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{watch, Mutex as AsyncMutex, MutexGuard};

use crate::remote_error::now_ms;

const WORKER_SOURCE: &str = include_str!("ytdlp_worker.py");
const INTERACTIVE_SLOTS: usize = 2;
const DOWNLOAD_IDLE_MS: u64 = 5 * 60 * 1000;
const REAP_INTERVAL: Duration = Duration::from_secs(30);

pub type Progress = Arc<dyn Fn(f64) + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Interactive,
    Download,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Role::Interactive => "interactive",
            Role::Download => "download",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkerError {
    Spawn(String),
    Timeout,
    Cancelled,
    Crashed(String),
    Remote(String),
}

impl std::fmt::Display for WorkerError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WorkerError::Spawn(detail) => write!(formatter, "yt-dlp worker başlatılamadı: {detail}"),
            WorkerError::Timeout => write!(formatter, "yt-dlp worker zaman aşımına uğradı"),
            WorkerError::Cancelled => write!(formatter, "yt-dlp isteği iptal edildi"),
            WorkerError::Crashed(detail) => write!(formatter, "yt-dlp worker çöktü: {detail}"),
            WorkerError::Remote(message) => write!(formatter, "{message}"),
        }
    }
}

struct Worker {
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    last_used: u64,
}

impl Worker {
    fn spawn(python: &str, role: Role) -> Result<Self, WorkerError> {
        let mut command = Command::new(python);
        command
            .arg("-u")
            .arg("-c")
            .arg(WORKER_SOURCE)
            .arg(role.name())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.as_std_mut().process_group(0);
        }
        let mut child = command
            .spawn()
            .map_err(|error| WorkerError::Spawn(error.to_string()))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| WorkerError::Spawn("stdin yok".to_string()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| WorkerError::Spawn("stdout yok".to_string()))?;
        if let Some(mut stderr) = child.stderr.take() {
            tauri::async_runtime::spawn(async move {
                let mut sink = [0u8; 4096];
                while matches!(stderr.read(&mut sink).await, Ok(read) if read > 0) {}
            });
        }
        Ok(Self {
            child,
            stdin,
            lines: BufReader::new(stdout).lines(),
            last_used: now_ms(),
        })
    }

    fn kill(&mut self) {
        if let Some(pid) = self.child.id() {
            crate::process_api::terminate_pid_tree(pid);
        }
        let _ = self.child.start_kill();
    }

    fn has_exited(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }

    async fn exchange(
        &mut self,
        id: u64,
        request: &str,
        progress: Option<&Progress>,
    ) -> Result<Value, WorkerError> {
        self.stdin
            .write_all(request.as_bytes())
            .await
            .map_err(|error| WorkerError::Crashed(error.to_string()))?;
        self.stdin
            .flush()
            .await
            .map_err(|error| WorkerError::Crashed(error.to_string()))?;
        loop {
            let line = match self.lines.next_line().await {
                Ok(Some(line)) => line,
                Ok(None) => return Err(WorkerError::Crashed("stdout kapandı".to_string())),
                Err(error) => return Err(WorkerError::Crashed(error.to_string())),
            };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message.get("event").and_then(Value::as_str) == Some("fatal") {
                let detail = message
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("bilinmeyen hata");
                return Err(WorkerError::Spawn(detail.to_string()));
            }
            if message.get("id").and_then(Value::as_u64) != Some(id) {
                continue;
            }
            if message.get("event").and_then(Value::as_str) == Some("progress") {
                if let (Some(report), Some(percent)) =
                    (progress, message.get("percent").and_then(Value::as_f64))
                {
                    report(percent);
                }
                continue;
            }
            if message.get("ok").and_then(Value::as_bool) == Some(true) {
                return Ok(message.get("result").cloned().unwrap_or(Value::Null));
            }
            let detail = message
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("bilinmeyen worker hatası");
            return Err(WorkerError::Remote(detail.to_string()));
        }
    }
}

pub struct Pool {
    interactive: Vec<AsyncMutex<Option<Worker>>>,
    download: Arc<AsyncMutex<Option<Worker>>>,
    reaper_started: AtomicBool,
    next_id: AtomicU64,
}

impl Pool {
    pub fn new() -> Self {
        Self {
            interactive: (0..INTERACTIVE_SLOTS)
                .map(|_| AsyncMutex::new(None))
                .collect(),
            download: Arc::new(AsyncMutex::new(None)),
            reaper_started: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
        }
    }

    fn ensure_reaper(&self) {
        if self.reaper_started.swap(true, Ordering::AcqRel) {
            return;
        }
        let slot = self.download.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(REAP_INTERVAL).await;
                let mut guard = slot.lock().await;
                let idle = guard.as_ref().is_some_and(|worker| {
                    now_ms().saturating_sub(worker.last_used) > DOWNLOAD_IDLE_MS
                });
                if idle {
                    if let Some(mut worker) = guard.take() {
                        worker.kill();
                    }
                }
            }
        });
    }

    async fn lease(&self, role: Role) -> MutexGuard<'_, Option<Worker>> {
        match role {
            Role::Download => {
                self.ensure_reaper();
                self.download.lock().await
            }
            Role::Interactive => {
                for slot in &self.interactive {
                    if let Ok(guard) = slot.try_lock() {
                        return guard;
                    }
                }
                self.interactive[0].lock().await
            }
        }
    }

    pub async fn call(
        &self,
        app: &AppHandle,
        python: &str,
        role: Role,
        method: &str,
        params: Value,
        timeout_ms: u64,
        cancel: Option<watch::Receiver<bool>>,
        progress: Option<Progress>,
    ) -> Result<Value, WorkerError> {
        #[cfg(not(windows))]
        let _ = app;
        let mut slot = self.lease(role).await;
        if slot.as_mut().is_some_and(|worker| worker.has_exited()) {
            *slot = None;
        }
        if slot.is_none() {
            let worker = Worker::spawn(python, role)?;
            #[cfg(windows)]
            if let Some(pid) = worker.child.id() {
                app.state::<crate::ShellState>()
                    .assign_pid(pid)
                    .map_err(|error| WorkerError::Spawn(error.to_string()))?;
            }
            *slot = Some(worker);
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let request = format!("{}\n", json!({"id": id, "method": method, "params": params}));
        let outcome = {
            let worker = slot.as_mut().expect("worker was spawned above");
            tokio::select! {
                result = worker.exchange(id, &request, progress.as_ref()) => result,
                _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => Err(WorkerError::Timeout),
                _ = wait_cancelled(cancel) => Err(WorkerError::Cancelled),
            }
        };
        match &outcome {
            Ok(_) | Err(WorkerError::Remote(_)) => {
                if let Some(worker) = slot.as_mut() {
                    worker.last_used = now_ms();
                }
            }
            Err(_) => {
                if let Some(mut worker) = slot.take() {
                    worker.kill();
                }
            }
        }
        outcome
    }

    pub fn stop_all(&self) {
        for slot in &self.interactive {
            if let Ok(mut guard) = slot.try_lock() {
                if let Some(mut worker) = guard.take() {
                    worker.kill();
                }
            }
        }
        if let Ok(mut guard) = self.download.try_lock() {
            if let Some(mut worker) = guard.take() {
                worker.kill();
            }
        }
    }
}

async fn wait_cancelled(cancel: Option<watch::Receiver<bool>>) {
    let Some(mut receiver) = cancel else {
        std::future::pending::<()>().await;
        return;
    };
    loop {
        if *receiver.borrow() {
            return;
        }
        if receiver.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(id: u64, method: &str) -> String {
        format!("{}\n", json!({"id": id, "method": method, "params": {}}))
    }

    #[tokio::test]
    async fn worker_answers_ping_and_survives_a_remote_error() {
        if std::process::Command::new("python")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }
        let mut worker = Worker::spawn("python", Role::Interactive).expect("worker spawns");
        let ping = worker
            .exchange(1, &request(1, "ping"), None)
            .await
            .expect("ping answers");
        assert!(ping.get("ytDlpVersion").and_then(Value::as_str).is_some());
        let refused = worker.exchange(2, &request(2, "unknown"), None).await;
        assert!(matches!(refused, Err(WorkerError::Remote(_))));
        assert!(!worker.has_exited());
        worker.kill();
    }

    #[tokio::test]
    async fn a_missing_interpreter_is_reported_and_never_replaced() {
        let outcome = Worker::spawn("turkify-no-such-interpreter", Role::Download);
        assert!(matches!(outcome, Err(WorkerError::Spawn(_))));
    }
}
