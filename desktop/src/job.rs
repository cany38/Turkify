use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::io::AsRawHandle;
use std::process::Child;
use std::ptr::null;
use std::sync::atomic::{AtomicUsize, Ordering};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};

pub struct Job(HANDLE);

static ACTIVE_JOB: AtomicUsize = AtomicUsize::new(0);

unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    pub fn new() -> io::Result<Self> {
        unsafe {
            let handle = CreateJobObjectW(null(), null());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let mut information: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            information.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let assigned = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &information as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if assigned == 0 {
                let error = io::Error::last_os_error();
                CloseHandle(handle);
                return Err(error);
            }
            ACTIVE_JOB.store(handle as usize, Ordering::SeqCst);
            Ok(Self(handle))
        }
    }

    pub fn assign_pid(&self, pid: u32) -> io::Result<()> {
        assign_pid_to(self.0, pid)
    }

    pub fn assign(&self, child: &Child) -> io::Result<()> {
        let assigned = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) };
        if assigned == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        ACTIVE_JOB.store(0, Ordering::SeqCst);
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn assign_pid_to(job: HANDLE, pid: u32) -> io::Result<()> {
    unsafe {
        let process = OpenProcess(
            windows_sys::Win32::System::Threading::PROCESS_SET_QUOTA
                | windows_sys::Win32::System::Threading::PROCESS_TERMINATE,
            0,
            pid,
        );
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        let assigned = AssignProcessToJobObject(job, process as HANDLE);
        let error = if assigned == 0 {
            Some(io::Error::last_os_error())
        } else {
            None
        };
        CloseHandle(process);
        match error {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

/// Attaches a helper process to the shell's job without needing the AppHandle.
/// Used by synchronous probes that run on blocking threads (e.g. media/list).
pub fn assign_pid_to_active_job(pid: u32) -> io::Result<()> {
    let job = ACTIVE_JOB.load(Ordering::SeqCst) as HANDLE;
    if job.is_null() {
        return Ok(());
    }
    assign_pid_to(job, pid)
}

pub fn process_name_if_alive(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut exit_code = 0;
        let alive = GetExitCodeProcess(handle, &mut exit_code) != 0 && exit_code == 259;
        let name = if alive {
            let mut buffer = [0u16; 1024];
            let mut length = buffer.len() as u32;
            if QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length) != 0 {
                let path = String::from_utf16_lossy(&buffer[..length as usize]);
                std::path::Path::new(&path)
                    .file_name()
                    .map(|name| name.to_string_lossy().to_ascii_lowercase())
            } else {
                None
            }
        } else {
            None
        };
        CloseHandle(handle);
        alive.then_some(name.unwrap_or_default())
    }
}
