//! Watches Windows output endpoints and tells the page when one disappears.
//!
//! WebView2 reports a single anonymous `audiooutput` until the host grants a
//! media permission this app never asks for, so the page alone cannot notice
//! an unplug. WinMM's output list does show the real endpoints, and a removed
//! headphone jack, Bluetooth speaker or USB DAC leaves that list. The poll
//! lives in the shell and only forwards a tiny DOM event.

#[cfg(windows)]
pub fn start(window: tauri::WebviewWindow) {
    use std::thread;
    use std::time::Duration;
    use windows_sys::Win32::Media::Audio::{waveOutGetDevCapsW, waveOutGetNumDevs, WAVEOUTCAPSW};

    fn snapshot() -> Vec<String> {
        unsafe {
            let count = waveOutGetNumDevs();
            let mut names = Vec::with_capacity(count as usize);
            for index in 0..count {
                let mut caps: WAVEOUTCAPSW = std::mem::zeroed();
                let result = waveOutGetDevCapsW(
                    index as usize,
                    &mut caps,
                    std::mem::size_of::<WAVEOUTCAPSW>() as u32,
                );
                if result != 0 {
                    continue;
                }
                // The caps struct is packed; read the fixed-size name array
                // through an unaligned copy before borrowing it.
                let name: [u16; 32] =
                    std::ptr::read_unaligned(std::ptr::addr_of!(caps.szPname));
                let length = name
                    .iter()
                    .position(|value| *value == 0)
                    .unwrap_or(name.len());
                names.push(String::from_utf16_lossy(&name[..length]));
            }
            names.sort();
            names
        }
    }

    thread::spawn(move || {
        let mut previous = snapshot();
        loop {
            thread::sleep(Duration::from_millis(1_500));
            let next = snapshot();
            // An added device is silent on its own; only a vanished endpoint
            // (or a route that left a removed one) may stop the music.
            let removed = next.len() < previous.len()
                || previous.iter().any(|name| !next.contains(name));
            if removed {
                let _ = window.eval(
                    "window.dispatchEvent(new CustomEvent('turkify:audio-output-disconnected'))",
                );
            }
            previous = next;
        }
    });
}
