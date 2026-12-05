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
        fs::write(&self.pid_file, pgid.to_string())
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
            .and_then(|value| value.trim().parse::<i32>().ok());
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

fn cleanup_stale(pid_file: &Path, app_dir: &Path) {
    let Some(pgid) = fs::read_to_string(pid_file)
        .ok()
        .and_then(|value| value.trim().parse::<i32>().ok())
    else {
        return;
    };
    if pgid <= 1 {
        return;
    }
    if !process_alive(pgid) {
        let _ = fs::remove_file(pid_file);
        return;
    }
    let matches = process_command(pgid)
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
