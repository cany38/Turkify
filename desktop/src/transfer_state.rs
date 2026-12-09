use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::watch;

use crate::remote_error::now_ms;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferJob {
    pub id: String,
    pub device_url: String,
    pub state: String,
    pub total: u64,
    pub copied: u64,
    pub skipped: u64,
    pub failed: u64,
    pub current_file: Option<String>,
    pub error: Option<String>,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub library_merged: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sync_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_error: Option<String>,
}

impl TransferJob {
    fn new(id: String, device_url: String) -> Self {
        Self {
            id,
            device_url,
            state: "running".into(),
            total: 0,
            copied: 0,
            skipped: 0,
            failed: 0,
            current_file: None,
            error: None,
            last_error: None,
            library_merged: None,
            sync_error: None,
            settings_state: None,
            settings_error: None,
            started_at: now_ms(),
            finished_at: None,
        }
    }
}

pub struct TransferState {
    pub jobs: Arc<Mutex<HashMap<String, TransferJob>>>,
    pub aborts: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    pub client: reqwest::Client,
    closing: AtomicBool,
    writers: Arc<AtomicUsize>,
}

/// Keeps the process from sweeping partials while a copy is still writing.
pub struct TransferWriter {
    writers: Arc<AtomicUsize>,
}

impl Drop for TransferWriter {
    fn drop(&mut self) {
        self.writers.fetch_sub(1, Ordering::SeqCst);
    }
}

impl TransferState {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            jobs: Arc::new(Mutex::new(HashMap::new())),
            aborts: Arc::new(Mutex::new(HashMap::new())),
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::limited(3))
                .build()
                .expect("transfer client"),
            closing: AtomicBool::new(false),
            writers: Arc::new(AtomicUsize::new(0)),
        })
    }

    pub fn writer(&self) -> TransferWriter {
        self.writers.fetch_add(1, Ordering::SeqCst);
        TransferWriter {
            writers: self.writers.clone(),
        }
    }

    pub fn writer_count(&self) -> usize {
        self.writers.load(Ordering::SeqCst)
    }

    pub fn active(&self) -> bool {
        if self.writer_count() > 0 {
            return true;
        }
        let has_aborts = !self.aborts.lock().unwrap().is_empty();
        let has_running = self
            .jobs
            .lock()
            .unwrap()
            .values()
            .any(|job| job.state == "running");
        has_aborts || has_running
    }

    /// Stops new transfers, aborts every running one and releases its job now.
    pub fn begin_shutdown(&self) {
        self.closing.store(true, Ordering::SeqCst);
        for abort in self.aborts.lock().unwrap().values() {
            let _ = abort.send(true);
        }
        let mut jobs = self.jobs.lock().unwrap();
        for job in jobs.values_mut() {
            if job.state == "running" {
                job.state = "cancelled".into();
                job.finished_at = Some(now_ms());
            }
        }
    }

    /// Gives active writers a bounded chance to remove their partial files.
    pub fn wait_idle(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while self.active() {
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        true
    }

    pub fn latest(&self) -> Option<TransferJob> {
        self.jobs
            .lock()
            .unwrap()
            .values()
            .max_by_key(|job| job.started_at)
            .cloned()
    }

    pub fn running(&self) -> Option<TransferJob> {
        self.jobs
            .lock()
            .unwrap()
            .values()
            .find(|job| job.state == "running")
            .cloned()
    }

    pub fn reserve(&self, device_url: String) -> Option<String> {
        let mut jobs = self.jobs.lock().unwrap();
        if self.closing.load(Ordering::SeqCst) {
            return None;
        }
        if jobs.values().any(|job| job.state == "running") {
            return None;
        }
        let id = uuid::Uuid::new_v4().to_string();
        jobs.insert(id.clone(), TransferJob::new(id.clone(), device_url));
        Some(id)
    }

    pub fn release(&self, id: &str, error: Option<String>) {
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(job) = jobs.get_mut(id) {
            job.state = if error.is_some() {
                "error".into()
            } else {
                "cancelled".into()
            };
            job.error = error;
            job.finished_at = Some(now_ms());
        }
        drop(jobs);
        self.sweep();
    }

    pub fn cancel(&self, id: &str) -> bool {
        if let Some(abort) = self.aborts.lock().unwrap().get(id).cloned() {
            let _ = abort.send(true);
            return true;
        }
        if self
            .jobs
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|job| job.state == "running")
        {
            self.release(id, None);
            return true;
        }
        false
    }

    pub fn sweep(&self) {
        let cutoff = now_ms().saturating_sub(10 * 60 * 1000);
        let mut jobs = self.jobs.lock().unwrap();
        let mut finished = jobs
            .values()
            .filter(|job| job.state != "running")
            .map(|job| (job.id.clone(), job.finished_at.unwrap_or(0)))
            .collect::<Vec<_>>();
        finished.sort_by_key(|(_, finished)| std::cmp::Reverse(*finished));
        let keep = finished
            .into_iter()
            .take(8)
            .map(|(id, _)| id)
            .collect::<std::collections::HashSet<_>>();
        jobs.retain(|id, job| {
            job.state == "running"
                || (keep.contains(id) && job.finished_at.is_some_and(|finished| finished >= cutoff))
        });
        self.aborts
            .lock()
            .unwrap()
            .retain(|id, _| jobs.contains_key(id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_cancels_watch_and_rejects_new_work() {
        let state = TransferState::new();
        let id = state.reserve("http://127.0.0.1:1".into()).expect("reserve");
        let (abort, mut cancel) = watch::channel(false);
        state.aborts.lock().unwrap().insert(id.clone(), abort);

        state.begin_shutdown();

        assert!(cancel.has_changed().unwrap());
        assert!(*cancel.borrow_and_update());
        assert!(state.reserve("http://127.0.0.1:2".into()).is_none());
        assert!(state.running().is_none());
        assert!(state.active());

        state.aborts.lock().unwrap().remove(&id);
        state.jobs.lock().unwrap().clear();
        assert!(!state.active());
    }

    #[test]
    fn writer_guard_tracks_active_copies() {
        let state = TransferState::new();
        let first = state.writer();
        let second = state.writer();
        assert_eq!(state.writer_count(), 2);

        drop(first);
        assert_eq!(state.writer_count(), 1);
        assert!(state.active());

        drop(second);
        assert_eq!(state.writer_count(), 0);
        assert!(!state.active());
    }

    #[test]
    fn wait_idle_returns_when_nothing_is_writing() {
        let state = TransferState::new();
        assert!(state.wait_idle(Duration::from_millis(100)));
    }
}
