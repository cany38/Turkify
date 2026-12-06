use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use std::os::unix::process::CommandExt;

pub struct UnixJob {
    pgid: Mutex<Option<i32>>,
    pid_file: PathBuf,
}

impl UnixJob {
    pub fn new(runtime: &Path, app_dir: &Path) -> io::Result<Self> {
        let pid_file = runtime.join("desktop-server.pid");
        cleanup_stale(&pid_file, app_dir);
        Ok(Self {
            pgid: Mutex::new(None),
            pid_file,
        })
    }

    pub fn assign(&self, child: &Child) -> io::Result<()> {
        let pgid = child.id() as i32;
        let previous = self.pgid.lock().unwrap().replace(pgid);
        if let Some(previous) = previous {
            if previous != pgid {
                terminate_process_group(previous);
            }
        }
        // The PID alone is not an identity: the kernel reuses it. Keep the
        // process start time next to it so stale cleanup can prove the group
        // still belongs to the server this install started.
        let start = process_start_token(child.id()).unwrap_or_default();
        fs::write(&self.pid_file, format!("{pgid} {start}"))
    }
}

impl Drop for UnixJob {
    fn drop(&mut self) {
        let pgid = self.pgid.lock().unwrap().take();
        if let Some(pgid) = pgid {
            terminate_process_group(pgid);
        }
        let owned = fs::read_to_string(&self.pid_file)
            .ok()
            .and_then(|value| value.split_whitespace().next()?.parse::<i32>().ok());
        if owned == pgid {
            let _ = fs::remove_file(&self.pid_file);
        }
    }
}

pub fn configure_command(command: &mut Command) {
    command.process_group(0);
}

pub fn process_name_if_alive(pid: u32) -> Option<String> {
    if !process_alive(pid as i32) {
        return None;
    }
    let command = process_command(pid as i32)?;
    let executable = command.split_whitespace().next()?;
    Path::new(executable)
        .file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
}

fn parse_pid_file(pid_file: &Path) -> Option<(i32, Option<String>)> {
    let contents = fs::read_to_string(pid_file).ok()?;
    let mut parts = contents.split_whitespace();
    let pgid = parts.next()?.parse::<i32>().ok()?;
    let start = parts.next().map(str::to_string);
    Some((pgid, start))
}

fn cleanup_stale(pid_file: &Path, app_dir: &Path) {
    let Some((pgid, saved_start)) = parse_pid_file(pid_file) else {
        return;
    };
    if pgid <= 1 {
        return;
    }
    if !process_alive(pgid) {
        let _ = fs::remove_file(pid_file);
        return;
    }
    // A recycled PID must not turn into a kill signal for an unrelated
    // process group. Require the executable to be the Node server, the
    // command line to belong to this app, and (when recorded) the kernel
    // start time to match the process the pidfile was written for.
    let start_matches = match saved_start {
        Some(saved) => process_start_token(pgid as u32).as_deref() == Some(saved.as_str()),
        None => true,
    };
    let matches = process_is_node(pgid)
        && start_matches
        && process_command(pgid)
            .map(|command| command.contains(&app_dir.to_string_lossy().to_string()))
            .unwrap_or(false);
    if matches {
        terminate_process_group(pgid);
        let _ = fs::remove_file(pid_file);
    }
}

fn process_alive(pid: i32) -> bool {
    unsafe {
        if libc::kill(pid, 0) == 0 {
            return true;
        }
        io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
}

fn group_alive(pgid: i32) -> bool {
    pgid > 1 && process_alive(-pgid)
}

fn terminate_process_group(pgid: i32) {
    if pgid <= 1 {
        return;
    }
    unsafe {
        libc::kill(-pgid, libc::SIGTERM);
    }
    for _ in 0..30 {
        if !group_alive(pgid) {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    unsafe {
        libc::kill(-pgid, libc::SIGKILL);
    }
}

#[cfg(target_os = "linux")]
fn process_executable(pid: i32) -> Option<PathBuf> {
    fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
fn process_executable(pid: i32) -> Option<PathBuf> {
    let output = Command::new("ps")
        .arg("-o")
        .arg("comm=")
        .arg("-p")
        .arg(pid.to_string())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let command = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if command.is_empty() {
        None
    } else {
        Some(PathBuf::from(command))
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn process_executable(_pid: i32) -> Option<PathBuf> {
    None
}

fn process_is_node(pid: i32) -> bool {
    process_executable(pid)
        .and_then(|path| path.file_name().map(|name| name.to_string_lossy().to_ascii_lowercase()))
        .map(|name| name == "node" || name == "nodejs")
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn process_start_token(pid: u32) -> Option<String> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields = stat.get(stat.rfind(')')? + 1..)?.split_whitespace().collect::<Vec<_>>();
    fields.get(19).map(|value| (*value).to_string())
}

#[cfg(target_os = "macos")]
fn process_start_token(pid: u32) -> Option<String> {
    let output = Command::new("ps")
        .arg("-o")
        .arg("lstart=")
        .arg("-p")
        .arg(pid.to_string())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let token = String::from_utf8_lossy(&output.stdout)
        .trim()
        .replace(' ', "_");
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn process_start_token(_pid: u32) -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
fn process_command(pid: i32) -> Option<String> {
    fs::read(format!("/proc/{pid}/cmdline"))
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).replace('\0', " "))
}

#[cfg(target_os = "macos")]
fn process_command(pid: i32) -> Option<String> {
    let output = Command::new("ps")
        .arg("-o")
        .arg("command=")
        .arg("-p")
        .arg(pid.to_string())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pid_file_keeps_pgid_and_start_token() {
        let dir = std::env::temp_dir().join(format!("turkify-pidfile-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("desktop-server.pid");
        fs::write(&path, "4242 123456").unwrap();
        assert_eq!(parse_pid_file(&path), Some((4242, Some("123456".to_string()))));
        fs::write(&path, "4242").unwrap();
        assert_eq!(parse_pid_file(&path), Some((4242, None)));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn current_process_has_a_start_token() {
        assert!(process_start_token(std::process::id()).is_some());
    }
}