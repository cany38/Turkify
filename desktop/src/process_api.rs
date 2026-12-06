use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};

use crate::download_coordinator::DownloadCoordinator;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChildPurpose {
    Badge,
    Playback,
    Download,
}

#[derive(Debug, Default)]
pub struct CommandResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub aborted: bool,
}

struct RegistrationGuard {
    coordinator: Arc<DownloadCoordinator>,
    id: uuid::Uuid,
}

impl Drop for RegistrationGuard {
    fn drop(&mut self) {
        self.coordinator.finish_rust_child(self.id);
    }
}

struct OwnedChild {
    child: Child,
    alive: bool,
}

impl OwnedChild {
    fn terminate_tree(&mut self) {
        if !self.alive {
            return;
        }
        self.alive = false;
        if let Some(pid) = self.child.id() {
            terminate_pid_tree(pid);
        }
        #[cfg(not(windows))]
        {
            let _ = self.child.start_kill();
        }
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        self.terminate_tree();
    }
}

pub(crate) fn terminate_pid_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill.exe")
            .args(["/pid", &pid.to_string(), "/T", "/F"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(0x08000000)
            .status();
    }
    #[cfg(not(windows))]
    {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}

pub async fn run_command(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    command: &str,
    args: &[String],
    timeout_ms: u64,
    purpose: ChildPurpose,
) -> CommandResult {
    let id = coordinator.begin_rust_child(purpose);
    let _registration = RegistrationGuard {
        coordinator: coordinator.clone(),
        id,
    };
    let result = run_owned_command(app, coordinator, id, command, args, timeout_ms).await;
    if result.code != Some(0) {
        coordinator.note_youtube_failure(&format!("{}\n{}", result.stdout, result.stderr));
    }
    result
}

async fn run_owned_command(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    id: uuid::Uuid,
    command: &str,
    args: &[String],
    timeout_ms: u64,
) -> CommandResult {
    let mut command = Command::new(command);
    command
        .args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => OwnedChild { child, alive: true },
        Err(error) => {
            return CommandResult {
                code: Some(1),
                stderr: error.to_string(),
                ..Default::default()
            }
        }
    };
    if let Some(pid) = child.child.id() {
        coordinator.register_rust_pid(id, pid);
    }
    #[cfg(windows)]
    if let Err(error) = app
        .state::<crate::ShellState>()
        .assign_pid(child.child.id().expect("child pid is available"))
    {
        return CommandResult {
            code: Some(1),
            stderr: error.to_string(),
            ..Default::default()
        };
    }
    let mut stdout = child.child.stdout.take().expect("stdout piped");
    let mut stderr = child.child.stderr.take().expect("stderr piped");
    let stdout_task = tauri::async_runtime::spawn(async move {
        let mut bytes = Vec::new();
        let result = stdout.read_to_end(&mut bytes).await;
        (result, bytes)
    });
    let stderr_task = tauri::async_runtime::spawn(async move {
        let mut bytes = Vec::new();
        let result = stderr.read_to_end(&mut bytes).await;
        (result, bytes)
    });

    let status = tokio::select! {
        status = child.child.wait() => {
            child.alive = false;
            Some(status)
        }
        _ = tokio::time::sleep(Duration::from_millis(timeout_ms)) => None,
    };
    let timed_out = status.is_none();
    if timed_out {
        child.terminate_tree();
        let _ = tokio::time::timeout(Duration::from_millis(750), child.child.wait()).await;
    }
    let code = match status {
        Some(Ok(status)) => status.code(),
        Some(Err(error)) => {
            return CommandResult {
                code: Some(1),
                stderr: error.to_string(),
                timed_out,
                ..Default::default()
            }
        }
        None => None,
    };
    let stdout = read_output(stdout_task, Duration::from_millis(750)).await;
    let stderr = read_output(stderr_task, Duration::from_millis(750)).await;
    CommandResult {
        code,
        stdout: stdout.unwrap_or_default(),
        stderr: stderr.unwrap_or_default(),
        timed_out,
        aborted: false,
    }
}

async fn read_output(
    task: tauri::async_runtime::JoinHandle<(std::io::Result<usize>, Vec<u8>)>,
    drain: Duration,
) -> Option<String> {
    match tokio::time::timeout(drain, task).await {
        Ok(Ok((Ok(_), bytes))) => Some(String::from_utf8_lossy(&bytes).into_owned()),
        _ => None,
    }
}

/// yt-dlp prints the real percent on both streams; each chunk is scanned.
pub fn parse_progress_percent(chunk: &str, mut on_value: impl FnMut(f64)) {
    let pattern = regex::Regex::new(r"(\d+(?:\.\d+)?)%").unwrap();
    for capture in pattern.captures_iter(chunk) {
        let Some(value) = capture
            .get(1)
            .and_then(|value| value.as_str().parse::<f64>().ok())
        else {
            continue;
        };
        if value.is_finite() {
            on_value(value);
        }
    }
}

fn spawn_progress_reader<R>(
    mut reader: R,
    progress: Option<Arc<dyn Fn(f64) + Send + Sync>>,
) -> tauri::async_runtime::JoinHandle<(std::io::Result<usize>, Vec<u8>)>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tauri::async_runtime::spawn(async move {
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        let mut total = 0usize;
        loop {
            match reader.read(&mut chunk).await {
                Ok(0) => break,
                Ok(read) => {
                    total += read;
                    bytes.extend_from_slice(&chunk[..read]);
                    if let Some(progress) = &progress {
                        let text = String::from_utf8_lossy(&chunk[..read]);
                        parse_progress_percent(&text, |value| progress(value));
                    }
                }
                Err(error) => return (Err(error), bytes),
            }
        }
        (Ok(total), bytes)
    })
}

enum CommandOutcome {
    Exit(Option<i32>),
    Timeout,
    Cancelled,
}

/// Download-path command: streaming progress, client cancellation and timeout.
/// Cancellation kills the whole tree and resolves within the same 750 ms grace
/// Next uses, so the queue slot is never held by a dead request.
pub async fn run_cancellable_command(
    app: &AppHandle,
    coordinator: &Arc<DownloadCoordinator>,
    command: &str,
    args: &[String],
    timeout_ms: u64,
    purpose: ChildPurpose,
    cancel: Option<tokio::sync::watch::Receiver<bool>>,
    progress: Option<Arc<dyn Fn(f64) + Send + Sync>>,
) -> CommandResult {
    if cancel.as_ref().is_some_and(|cancel| *cancel.borrow()) {
        return CommandResult {
            aborted: true,
            ..Default::default()
        };
    }
    let id = coordinator.begin_rust_child(purpose);
    let _registration = RegistrationGuard {
        coordinator: coordinator.clone(),
        id,
    };
    let mut command = Command::new(command);
    command
        .args(args)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = match command.spawn() {
        Ok(child) => OwnedChild { child, alive: true },
        Err(error) => {
            return CommandResult {
                code: Some(1),
                stderr: error.to_string(),
                aborted: cancel.as_ref().is_some_and(|cancel| *cancel.borrow()),
                ..Default::default()
            }
        }
    };
    if let Some(pid) = child.child.id() {
        coordinator.register_rust_pid(id, pid);
    }
    #[cfg(windows)]
    if let Err(error) = app
        .state::<crate::ShellState>()
        .assign_pid(child.child.id().expect("child pid is available"))
    {
        return CommandResult {
            code: Some(1),
            stderr: error.to_string(),
            ..Default::default()
        };
    }
    let stdout = child.child.stdout.take().expect("stdout piped");
    let stderr = child.child.stderr.take().expect("stderr piped");
    let stdout_task = spawn_progress_reader(stdout, progress.clone());
    let stderr_task = spawn_progress_reader(stderr, progress);

    let outcome = {
        let wait = child.child.wait();
        tokio::pin!(wait);
        let timeout = tokio::time::sleep(Duration::from_millis(timeout_ms));
        tokio::pin!(timeout);
        if let Some(mut cancel) = cancel.clone() {
            let cancelled = async move {
                if *cancel.borrow() {
                    return;
                }
                while cancel.changed().await.is_ok() {
                    if *cancel.borrow() {
                        return;
                    }
                }
            };
            tokio::select! {
                status = &mut wait => {
                    child.alive = false;
                    CommandOutcome::Exit(status.map(|status| status.code()).unwrap_or(None))
                }
                _ = &mut timeout => CommandOutcome::Timeout,
                _ = cancelled => CommandOutcome::Cancelled,
            }
        } else {
            tokio::select! {
                status = &mut wait => {
                    child.alive = false;
                    CommandOutcome::Exit(status.map(|status| status.code()).unwrap_or(None))
                }
                _ = &mut timeout => CommandOutcome::Timeout,
            }
        }
    };
    let aborted = matches!(outcome, CommandOutcome::Cancelled);
    let timed_out = matches!(outcome, CommandOutcome::Timeout);
    if aborted || timed_out {
        child.terminate_tree();
        let _ = tokio::time::timeout(Duration::from_millis(750), child.child.wait()).await;
    }
    let (stdout, stderr) = match tokio::time::timeout(Duration::from_millis(750), async {
        (stdout_task.await, stderr_task.await)
    })
    .await
    {
        Ok((stdout, stderr)) => (stdout, stderr),
        Err(_) => {
            return CommandResult {
                aborted,
                timed_out,
                ..Default::default()
            }
        }
    };
    let stdout = match stdout {
        Ok((Ok(_), bytes)) => String::from_utf8_lossy(&bytes).into_owned(),
        _ => String::new(),
    };
    let stderr = match stderr {
        Ok((Ok(_), bytes)) => String::from_utf8_lossy(&bytes).into_owned(),
        _ => String::new(),
    };
    let code = match outcome {
        CommandOutcome::Exit(code) => code,
        _ => None,
    };
    let result = CommandResult {
        code,
        stdout,
        stderr,
        timed_out,
        aborted,
    };
    // The download route only notes a real exit status; aborts/timeouts (null)
    // do not switch the badges off by themselves.
    if result.code.is_some_and(|code| code != 0) {
        coordinator.note_youtube_failure(&format!("{}\n{}", result.stdout, result.stderr));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_percent_is_parsed_from_chunks() {
        let mut values = Vec::new();
        parse_progress_percent("[download]  12.5% of 3.4MiB at 100KiB/s", |value| {
            values.push(value)
        });
        parse_progress_percent("[download] 100%", |value| values.push(value));
        assert_eq!(values, vec![12.5, 100.0]);
        let mut none = Vec::new();
        parse_progress_percent("no percent here", |value| none.push(value));
        assert!(none.is_empty());
    }

    #[test]
    fn command_result_defaults_to_not_aborted() {
        let result = CommandResult::default();
        assert!(!result.aborted);
        assert!(!result.timed_out);
        assert_eq!(result.code, None);
    }

    #[test]
    fn registration_guard_cleans_up_when_the_request_future_is_dropped() {
        let coordinator = Arc::new(DownloadCoordinator::new());
        let id = coordinator.begin_rust_child(ChildPurpose::Badge);
        assert_eq!(coordinator.active_ytdlp_count(), 1);
        drop(RegistrationGuard {
            coordinator: coordinator.clone(),
            id,
        });
        assert_eq!(coordinator.active_ytdlp_count(), 0);
    }
}
