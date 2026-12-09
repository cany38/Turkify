use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use regex::Regex;

use crate::process_api::ChildPurpose;
use crate::remote_error::now_ms;

const BADGE_GAP_MS: u64 = 5_000;
const BADGE_MAX_PER_MINUTE: usize = 6;
const BOT_CHECK_COOLDOWN_MS: u64 = 30 * 60 * 1000;
const DOWNLOAD_PAUSE_MS: u64 = 60_000;
const MINUTE_MS: u64 = 60_000;

pub struct DownloadCoordinator {
    rust_children: Mutex<HashMap<uuid::Uuid, (ChildPurpose, Option<u32>)>>,
    starts: Mutex<Vec<u64>>,
    cooldown_until: Mutex<u64>,
    download_pause_until: Mutex<u64>,
    pub media: crate::media_cache::MediaExtractCache,
    pub workers: crate::ytdlp_worker::Pool,
}

impl DownloadCoordinator {
    pub fn new() -> Self {
        Self {
            rust_children: Mutex::new(HashMap::new()),
            starts: Mutex::new(Vec::new()),
            cooldown_until: Mutex::new(0),
            download_pause_until: Mutex::new(0),
            media: crate::media_cache::MediaExtractCache::default(),
            workers: crate::ytdlp_worker::Pool::new(),
        }
    }

    pub fn begin_rust_child(&self, purpose: ChildPurpose) -> uuid::Uuid {
        let id = uuid::Uuid::new_v4();
        self.rust_children
            .lock()
            .unwrap()
            .insert(id, (purpose, None));
        id
    }

    pub fn register_rust_pid(&self, id: uuid::Uuid, pid: u32) {
        if let Some((_, process_id)) = self.rust_children.lock().unwrap().get_mut(&id) {
            *process_id = Some(pid);
        }
    }

    pub fn kill_purpose(&self, purpose: ChildPurpose) -> usize {
        let pids = self
            .rust_children
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, (child_purpose, _))| *child_purpose == purpose)
            .filter_map(|(_, (_, pid))| *pid)
            .collect::<Vec<_>>();
        let mut killed = 0;
        for pid in pids {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                if std::process::Command::new("taskkill.exe")
                    .args(["/pid", &pid.to_string(), "/T", "/F"])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .creation_flags(0x08000000)
                    .status()
                    .is_ok()
                {
                    killed += 1;
                }
            }
            #[cfg(not(windows))]
            {
                if unsafe { libc::kill(-(pid as i32), libc::SIGKILL) } == 0 {
                    killed += 1;
                }
            }
        }
        killed
    }

    pub fn finish_rust_child(&self, id: uuid::Uuid) {
        self.rust_children.lock().unwrap().remove(&id);
    }

    #[cfg(test)]
    pub fn active_ytdlp_count(&self) -> usize {
        self.rust_children.lock().unwrap().len()
    }

    pub fn cooldown_remaining(&self) -> u64 {
        self.cooldown_remaining_at(now_ms())
    }

    fn cooldown_remaining_at(&self, now: u64) -> u64 {
        self.cooldown_until.lock().unwrap().saturating_sub(now)
    }

    pub fn download_pause_remaining(&self) -> u64 {
        self.download_pause_until
            .lock()
            .unwrap()
            .saturating_sub(now_ms())
    }

    pub async fn take_badge_slot(&self) -> BadgeSlot {
        if self.cooldown_remaining() > 0 {
            return BadgeSlot::Cooldown;
        }
        let slot = {
            let mut starts = self.starts.lock().unwrap();
            let now = now_ms();
            let slot = now + badge_wait_ms(&mut starts, now);
            starts.push(slot);
            slot
        };
        loop {
            if self.cooldown_remaining() > 0 {
                return BadgeSlot::Cooldown;
            }
            let now = now_ms();
            if now >= slot {
                return BadgeSlot::Ok;
            }
            tokio::time::sleep(Duration::from_millis(slot - now)).await;
        }
    }

    pub fn note_youtube_failure(&self, output: &str) {
        self.note_youtube_failure_at(output, now_ms());
    }

    fn note_youtube_failure_at(&self, output: &str, now: u64) {
        if !is_youtube_bot_check(output) {
            return;
        }
        let mut current = self.cooldown_until.lock().unwrap();
        *current = (*current).max(now + BOT_CHECK_COOLDOWN_MS);
        drop(current);
        let mut download_pause = self.download_pause_until.lock().unwrap();
        *download_pause = (*download_pause).max(now + DOWNLOAD_PAUSE_MS);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BadgeSlot {
    Ok,
    Cooldown,
}

pub fn is_youtube_bot_check(output: &str) -> bool {
    Regex::new(r"(?i)(?:not a bot|too many requests|(?:HTTP(?:\s+Error)?|status(?:\s+code)?|code|error|returned)\s*:?\s*429\b|\b429\s+Too Many Requests\b)")
        .unwrap()
        .is_match(output)
}

fn badge_wait_ms(starts: &mut Vec<u64>, now: u64) -> u64 {
    starts.retain(|start| now.saturating_sub(*start) < MINUTE_MS);
    let mut wait = starts
        .last()
        .map(|last| last.saturating_add(BADGE_GAP_MS).saturating_sub(now))
        .unwrap_or(0);
    if starts.len() >= BADGE_MAX_PER_MINUTE {
        let oldest = starts[starts.len() - BADGE_MAX_PER_MINUTE];
        wait = wait.max(oldest.saturating_add(MINUTE_MS).saturating_sub(now));
    }
    wait
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bot_check_requires_real_http_context() {
        assert!(is_youtube_bot_check(
            "ERROR: HTTP Error 429: Too Many Requests"
        ));
        assert!(is_youtube_bot_check("Sign in to confirm you're not a bot"));
        assert!(!is_youtube_bot_check("duration 429 and bitrate 129"));
        assert!(!is_youtube_bot_check("HTTP Error 403: Forbidden"));
    }

    #[test]
    fn bot_check_pauses_badges_and_new_downloads_for_their_own_periods() {
        let coordinator = DownloadCoordinator::new();
        coordinator.note_youtube_failure_at("ERROR: HTTP Error 429", 1_000);
        assert_eq!(coordinator.cooldown_remaining_at(2_000), 1_799_000);
        assert_eq!(
            coordinator
                .download_pause_until
                .lock()
                .unwrap()
                .saturating_sub(2_000),
            59_000
        );
        coordinator.note_youtube_failure_at("ordinary extractor failure", 10_000);
        assert_eq!(coordinator.cooldown_remaining_at(10_000), 1_791_000);
    }

    #[test]
    fn badge_slots_have_a_gap_and_a_rolling_minute_cap() {
        let mut starts = vec![];
        assert_eq!(badge_wait_ms(&mut starts, 100_000), 0);
        starts.push(100_000);
        assert_eq!(badge_wait_ms(&mut starts, 101_000), 4_000);
        starts = (0..6).map(|index| 100_000 + index * 5_000).collect();
        assert_eq!(badge_wait_ms(&mut starts, 126_000), 34_000);
    }

    #[cfg(unix)]
    #[test]
    fn unix_kill_purpose_terminates_the_owned_process_group() {
        use std::os::unix::process::CommandExt;

        let coordinator = DownloadCoordinator::new();
        let mut child = std::process::Command::new("sh")
            .arg("-c")
            .arg("sleep 120")
            .process_group(0)
            .spawn()
            .unwrap();
        let id = coordinator.begin_rust_child(ChildPurpose::Download);
        coordinator.register_rust_pid(id, child.id());

        assert_eq!(coordinator.kill_purpose(ChildPurpose::Download), 1);
        assert!(!child.wait().unwrap().success());
    }

    #[test]
    fn child_registry_tracks_purpose_without_inventing_a_global_limit() {
        let coordinator = DownloadCoordinator::new();
        let first = coordinator.begin_rust_child(ChildPurpose::Badge);
        let second = coordinator.begin_rust_child(ChildPurpose::Playback);
        let third = coordinator.begin_rust_child(ChildPurpose::Download);
        assert_eq!(coordinator.active_ytdlp_count(), 3);
        coordinator.finish_rust_child(first);
        coordinator.finish_rust_child(second);
        coordinator.finish_rust_child(third);
        assert_eq!(coordinator.active_ytdlp_count(), 0);
    }
}
