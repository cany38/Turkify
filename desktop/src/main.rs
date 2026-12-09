#![cfg_attr(windows, windows_subsystem = "windows")]

mod codec_migration;
mod data_delete;
mod download_api;
mod download_coordinator;
mod download_support;
mod file_lock;
mod instagram;
mod instagram_api;
#[cfg(windows)]
mod job;
mod library;
mod library_write;
mod macos_paths;
mod audio_tags;
mod media;
mod media_cache;
mod media_delete;
mod media_extract;
mod media_list;
mod media_save;
mod migration;
mod playback_api;
mod process_api;
mod proxy;
mod remix_save;
mod remote_error;
mod settings_api;
mod share_gateway;
mod spotify_api;
mod static_files;
mod track_meta;
mod transfer_align;
mod transfer_api;
mod transfer_archive;
mod transfer_files;
mod transfer_merge;
mod transfer_peer;
mod transfer_run;
mod transfer_state;
#[cfg(unix)]
mod unix_proc;
mod update_api;
mod update_feed;
mod ui_crypto;
mod ui_vault;
#[cfg(test)]
mod ui_vault_tests;
mod youtube_api;
mod wrapped_twin;
mod wrapped_twin_api;
mod ytdlp_worker;

use std::env;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use tauri::webview::PageLoadEvent;
use tauri::{
    App, AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

#[cfg(windows)]
use job::process_name_if_alive;
#[cfg(windows)]
use job::Job;
#[cfg(unix)]
use unix_proc::process_name_if_alive;
#[cfg(windows)]
type PlatformJob = Job;
#[cfg(unix)]
type PlatformJob = unix_proc::UnixJob;

#[cfg(windows)]
const NODE_COMMAND: &str = "node.exe";
#[cfg(not(windows))]
const NODE_COMMAND: &str = "node";
#[cfg(windows)]
const NPM_COMMAND: &str = "npm.cmd";
#[cfg(not(windows))]
const NPM_COMMAND: &str = "npm";

pub(crate) fn executable_name(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

const HANDOFF_MARKER_KEY: &str = "turkify:app-handoff-imported:v1";
const MAX_HANDOFF_BYTES: u64 = 20 * 1024 * 1024;
static DESKTOP_LOG_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Auto,
    Prod,
    Dev,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ServerMode {
    Prod,
    Dev,
}

impl ServerMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Prod => "prod",
            Self::Dev => "dev",
        }
    }
}

#[cfg(test)]
pub(crate) static TEST_ENV_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug)]
struct Config {
    root: PathBuf,
    port: u16,
    mode: Option<Mode>,
    build: bool,
}

pub(crate) struct ShellState {
    job: Mutex<Option<PlatformJob>>,
    lock_path: PathBuf,
    runtime: PathBuf,
    app_dir: PathBuf,
    owns_lock: AtomicBool,
    splash_ready: AtomicBool,
    window_mode: Mutex<&'static str>,
    front_shutdown: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    next_spawn: Mutex<()>,
    closed: AtomicBool,
    transfer: Arc<crate::transfer_state::TransferState>,
    download: Mutex<Option<Arc<crate::download_api::DownloadShared>>>,
    dev_child: Mutex<Option<Child>>,
    pid: u32,
}

/// Directory holding `launcher.lock`. On Windows Launcher.bat keeps its lock
/// in `<root>/.runtime`; the desktop shell must use that same file or two
/// launchers both believe they own the start. Elsewhere the data-dir runtime
/// is the writable location.
fn launcher_lock_dir(root: &Path, runtime: &Path) -> PathBuf {
    if cfg!(windows) {
        root.join(".runtime")
    } else {
        runtime.to_path_buf()
    }
}

impl ShellState {
    fn new(runtime: &Path, root: &Path, server_mode: ServerMode) -> Self {
        Self {
            job: Mutex::new(None),
            lock_path: launcher_lock_dir(root, runtime).join("launcher.lock"),
            runtime: runtime.to_path_buf(),
            app_dir: root.join("app"),
            owns_lock: AtomicBool::new(false),
            splash_ready: AtomicBool::new(false),
            window_mode: Mutex::new(server_mode.as_str()),
            front_shutdown: Mutex::new(None),
            next_spawn: Mutex::new(()),
            closed: AtomicBool::new(false),
            transfer: crate::transfer_state::TransferState::new(),
            download: Mutex::new(None),
            dev_child: Mutex::new(None),
            pid: std::process::id(),
        }
    }

    fn ensure_job(&self, _app_dir: &Path) -> io::Result<()> {
        let mut slot = self.job.lock().unwrap();
        if slot.is_none() {
            #[cfg(windows)]
            {
                *slot = Some(Job::new()?);
            }
            #[cfg(unix)]
            {
                *slot = Some(unix_proc::UnixJob::new(&self.runtime, _app_dir)?);
            }
        }
        Ok(())
    }

    pub(crate) fn assign(&self, child: &Child) -> io::Result<()> {
        self.job
            .lock()
            .unwrap()
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "İş nesnesi kullanılamıyor."))?
            .assign(child)
    }

    #[cfg(windows)]
    pub(crate) fn assign_pid(&self, pid: u32) -> io::Result<()> {
        self.job
            .lock()
            .unwrap()
            .as_ref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "İş nesnesi kullanılamıyor."))?
            .assign_pid(pid)
    }

    fn lock_written(&self) {
        self.owns_lock.store(true, Ordering::SeqCst);
    }

    fn set_window_mode(&self, mode: &'static str) {
        *self.window_mode.lock().unwrap() = mode;
    }

    fn mode(&self) -> &'static str {
        *self.window_mode.lock().unwrap()
    }

    fn release_lock(&self) {
        if self.owns_lock.swap(false, Ordering::SeqCst) {
            remove_lock_if_pid(&self.lock_path, self.pid);
        }
    }

    pub(crate) fn register_download(&self, download: Arc<crate::download_api::DownloadShared>) {
        *self.download.lock().unwrap() = Some(download);
    }

    fn stop_downloads(&self) {
        if let Some(download) = self.download.lock().unwrap().as_ref().cloned() {
            download.stop_all();
        }
    }

    pub(crate) fn stop_active_work(&self) {
        self.stop_downloads();
        self.transfer.begin_shutdown();
        let _ = self.transfer.wait_idle(Duration::from_secs(2));
        self.job.lock().unwrap().take();
        // Data deletion reloads the UI in this same process, so the process
        // helpers must work again immediately: a missing job made every
        // playback/download/ffmpeg spawn fail until the app restarted.
        let _ = self.ensure_job(&self.app_dir);
    }

    /// Keeps the dev-mode Next child owned so its exit is reaped and not left
    /// as a zombie; production uses the static front server instead.
    fn retain_dev_child(&self, child: Child) {
        if let Some(mut previous) = self.dev_child.lock().unwrap().replace(child) {
            let _ = previous.kill();
            let _ = previous.wait();
        }
    }

    fn cleanup(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.release_lock();
        let _spawn = self.next_spawn.lock().unwrap();
        if let Some(shutdown) = self.front_shutdown.lock().unwrap().take() {
            let _ = shutdown.send(true);
        }
        self.stop_downloads();
        self.transfer.begin_shutdown();
        if !self.transfer.wait_idle(Duration::from_secs(2)) {
            desktop_log(
                &self.runtime,
                "Kapanış: aktif transfer 2 sn içinde durmadı; partial temizliği yine de çalıştı.",
            );
        }
        crate::transfer_files::sweep_partials(&crate::media::musics_dir(&self.runtime));
        if let Some(mut child) = self.dev_child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.job.lock().unwrap().take();
    }
}

#[derive(Deserialize)]
struct HandoffFile {
    entries: serde_json::Value,
}

struct PendingHandoff {
    script: String,
}

fn main() {
    let (config, argument_error) = match parse_args() {
        Ok(config) => (config, None),
        Err(message) => {
            let root = env::current_exe()
                .ok()
                .and_then(|path| path.parent().map(Path::to_path_buf))
                .unwrap_or_else(|| PathBuf::from("."));
            (
                Config {
                    root,
                    port: 3402,
                    mode: None,
                    build: false,
                },
                Some(message),
            )
        }
    };
    if let Err(error) = run(config, argument_error) {
        eprintln!("Turkify başlatılamadı: {error}");
    }
}

fn parse_args() -> Result<Config, String> {
    let root = env::current_exe()
        .map_err(|error| format!("Uygulama yolu okunamadı: {error}"))?
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "Uygulama klasörü bulunamadı.".to_string())?;
    parse_args_from(env::args_os().skip(1), root)
}

fn parse_args_from<I>(args: I, mut root: PathBuf) -> Result<Config, String>
where
    I: IntoIterator<Item = OsString>,
{
    let mut port = None;
    let mut mode = None;
    let mut build = false;
    let mut args = args.into_iter();
    while let Some(argument) = args.next() {
        match argument.to_string_lossy().as_ref() {
            "--root" => {
                root = PathBuf::from(
                    args.next()
                        .ok_or_else(|| "--root bir klasör ister.".to_string())?,
                );
            }
            "--port" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--port bir sayı ister.".to_string())?;
                port = Some(
                    value
                        .to_string_lossy()
                        .parse::<u16>()
                        .ok()
                        .filter(|port| *port > 0)
                        .ok_or_else(|| "Geçersiz port.".to_string())?,
                );
            }
            "--mode" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--mode auto, prod veya dev ister.".to_string())?;
                mode = Some(match value.to_string_lossy().as_ref() {
                    "auto" => Mode::Auto,
                    "prod" => Mode::Prod,
                    "dev" => Mode::Dev,
                    _ => {
                        return Err(format!(
                            "Geçersiz mod: {}. auto, prod veya dev kullanın.",
                            value.to_string_lossy()
                        ))
                    }
                });
            }
            "--build" => build = true,
            arg if arg.starts_with("-psn_") => {}
            _ => {
                return Err(format!(
                    "Bilinmeyen argüman: {}",
                    argument.to_string_lossy()
                ))
            }
        }
    }
    let root = resolve_packaged_root(root);
    let port = port.unwrap_or_else(|| default_port(&root));
    Ok(Config {
        root,
        port,
        mode,
        build,
    })
}

fn resolve_packaged_root(root: PathBuf) -> PathBuf {
    if root.join("app").join("package.json").is_file() {
        return root;
    }
    if let Some(prefix) = root.parent() {
        for candidate in [prefix.join("Resources"), prefix.join("lib").join("Turkify")] {
            if candidate.join("app").join("package.json").is_file() {
                return candidate;
            }
        }
    }
    root
}

fn default_port(root: &Path) -> u16 {
    let command = fs::read_to_string(root.join("app").join("package.json"))
        .ok()
        .and_then(|contents| serde_json::from_str::<serde_json::Value>(&contents).ok())
        .and_then(|package| {
            package
                .get("scripts")
                .and_then(|scripts| scripts.get("dev"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        });
    let Some(command) = command else {
        return 3402;
    };
    let mut parts = command.split_whitespace();
    while let Some(part) = parts.next() {
        if part == "--port" {
            if let Some(port) = parts.next().and_then(|value| value.parse::<u16>().ok()) {
                return port;
            }
        }
    }
    3402
}

fn read_desktop_mode(root: &Path) -> Mode {
    let value = fs::read_to_string(root.join(".runtime").join("desktop-mode"))
        .ok()
        .map(|value| value.trim().to_ascii_lowercase());
    match value.as_deref() {
        Some("prod") => Mode::Prod,
        Some("dev") => Mode::Dev,
        _ => Mode::Auto,
    }
}

fn requested_mode(config: &Config) -> Mode {
    config
        .mode
        .unwrap_or_else(|| read_desktop_mode(&config.root))
}

fn select_server_mode(mode: Mode, _prod_build_matches: bool) -> ServerMode {
    match mode {
        Mode::Auto | Mode::Prod => ServerMode::Prod,
        Mode::Dev => ServerMode::Dev,
    }
}

fn invalid_root_message(root: &Path) -> String {
    format!(
        "Turkify klasörü bulunamadı (app/package.json yok): {}. macOS'ta Turkify.app'i Turkify klasörünün içinden çalıştırın; masaüstüne taşımak yerine kısayol oluşturun.",
        root.display()
    )
}

fn profile_home_dir() -> PathBuf {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn profile_allowed_roots(runtime: &Path) -> Vec<PathBuf> {
    let data_root = runtime
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| runtime.to_path_buf());
    vec![runtime.to_path_buf(), data_root, profile_home_dir()]
}

fn clear_pending_webview_profiles(runtime: &Path, profiles: &[PathBuf]) -> io::Result<()> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    crate::data_delete::clear_pending_profiles(
        runtime,
        profiles,
        &profile_allowed_roots(runtime),
        now,
    )
}

pub(crate) fn clear_pending_webview_profile(runtime: &Path) -> io::Result<()> {
    #[cfg(target_os = "macos")]
    let profiles =
        crate::macos_paths::webkit_profile_dirs(&home_dir(), "com.cany38.turkify.desktop");
    #[cfg(not(target_os = "macos"))]
    let profiles = vec![runtime.join("webview2-app")];
    clear_pending_webview_profiles(runtime, &profiles)
}

fn run(config: Config, argument_error: Option<String>) -> Result<(), Box<dyn std::error::Error>> {
    let startup_error = match argument_error {
        Some(message) => Some(message),
        None if !config.root.join("app").join("package.json").is_file() => {
            Some(invalid_root_message(&config.root))
        }
        None => None,
    };
    let error_mode = startup_error.is_some();
    let runtime = if error_mode {
        env::temp_dir().join("turkify-desktop-error")
    } else {
        crate::playback_api::data_dir(&config.root).join(".runtime")
    };
    let launch_nonce = if error_mode {
        String::new()
    } else {
        let nonce = prepare_launch_identity(&config.root, &runtime, config.port);
        env::set_var("TURKIFY_INSTANCE", &nonce);
        nonce
    };
    clear_pending_webview_profile(&runtime)?;
    #[cfg(not(target_os = "macos"))]
    fs::create_dir_all(runtime.join("webview2-app"))?;
    desktop_log(&runtime, "Açılış: süreç başlangıcı");
    let server_mode = if error_mode {
        ServerMode::Dev
    } else {
        select_server_mode(requested_mode(&config), true)
    };
    let state = ShellState::new(&runtime, &config.root, server_mode);
    if env::var_os("TURKIFY_TOOLS_DIR").is_none() {
        let tools = config.root.join("tools");
        if tools.is_dir() {
            env::set_var("TURKIFY_TOOLS_DIR", tools);
        }
    }
    if env::var_os("TURKIFY_SCRIPTS_DIR").is_none() {
        env::set_var(
            "TURKIFY_SCRIPTS_DIR",
            config.root.join("app").join("scripts"),
        );
    }
    let startup_config = config.clone();
    let window_config = config.clone();
    let window_runtime = runtime.clone();
    let window_nonce = launch_nonce.clone();
    let connect_nonce = launch_nonce.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(state)
        .setup(move |app| {
            desktop_log(&window_runtime, "Açılış: pencere oluşturma başladı");
            let window = build_window(app, &window_config, &window_runtime, !error_mode, &window_nonce)?;
            desktop_log(&window_runtime, "Açılış: pencere oluşturuldu");
            let handle = app.handle().clone();
            let config = startup_config.clone();
            thread::spawn(move || {
                start_or_connect(handle, window, config, startup_error, server_mode, connect_nonce)
            });
            Ok(())
        })
        .build(tauri::generate_context!())?
        .run(|app, event| match event {
            RunEvent::ExitRequested { .. } | RunEvent::Exit => {
                app.state::<ShellState>().cleanup();
            }
            _ => {}
        });
    Ok(())
}

fn build_window(
    app: &App,
    config: &Config,
    runtime: &Path,
    allow_handoff: bool,
    nonce: &str,
) -> Result<WebviewWindow, Box<dyn std::error::Error>> {
    let handoff = if allow_handoff {
        load_handoff(runtime, config.port, nonce)
    } else {
        None
    };
    let handoff_pending = handoff.is_some();
    let handoff_timer_started = AtomicBool::new(false);
    let port = config.port;
    let window_mode = app.state::<ShellState>().mode();
    let product_name = app
        .config()
        .product_name
        .clone()
        .unwrap_or_else(|| "Turkify".to_string());
    let marker_script = format!(
        "window.__TURKIFY_APP__ = {{ shell: \"tauri\", version: {}, mode: {} }};",
        serde_json::to_string(env!("CARGO_PKG_VERSION"))?,
        serde_json::to_string(window_mode)?
    );
    #[cfg(windows)]
    let icon = tauri::image::Image::from_app_icon_resource(256)?;
    #[cfg(not(windows))]
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
    let page_load_runtime = runtime.to_path_buf();
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title(product_name)
        .icon(icon)?
        .inner_size(1280.0, 800.0)
        .min_inner_size(900.0, 600.0)
        .center()
        .initialization_script(marker_script)
        .on_navigation(move |url| {
            if is_app_url(url, port) || is_splash_url(url) {
                return true;
            }
            if url.scheme() == "http" || url.scheme() == "https" {
                let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
                return false;
            }
            true
        })
        .on_page_load(move |window, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) && is_splash_url(payload.url()) {
                desktop_log(&page_load_runtime, "Açılış: splash yüklendi");
                window
                    .app_handle()
                    .state::<ShellState>()
                    .splash_ready
                    .store(true, Ordering::SeqCst);
            }
            if matches!(payload.event(), PageLoadEvent::Started) && is_app_url(payload.url(), port)
            {
                desktop_log(&page_load_runtime, "Açılış: splash kapandı");
            }
            if matches!(payload.event(), PageLoadEvent::Finished) && is_app_url(payload.url(), port)
            {
                desktop_log(
                    &page_load_runtime,
                    &format!("Arayüz yüklendi: {}", payload.url()),
                );
                let mode = window.app_handle().state::<ShellState>().mode();
                if let Ok(mode) = serde_json::to_string(mode) {
                    let _ = window.eval(format!(
                        "window.__TURKIFY_APP__ && (window.__TURKIFY_APP__.mode = {mode});"
                    ));
                }
            }
            if handoff_pending
                && matches!(payload.event(), PageLoadEvent::Finished)
                && is_app_url(payload.url(), port)
                && !handoff_timer_started.swap(true, Ordering::SeqCst)
            {
                let marker = page_load_runtime.join("app-handoff.imported");
                thread::spawn(move || {
                    thread::sleep(Duration::from_secs(30));
                    let timestamp = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis();
                    let _ = fs::write(marker, timestamp.to_string());
                });
            }
        });
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.data_directory(runtime.join("webview2-app"));
    }
    if let Some(handoff) = handoff {
        builder = builder.initialization_script(handoff.script);
    }
    let window = builder.build()?;
    let close_app = window.app_handle().clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            close_app.exit(0);
        }
    });
    Ok(window)
}

fn is_app_url(url: &Url, port: u16) -> bool {
    url.scheme() == "http" && url.host_str() == Some("localhost") && url.port() == Some(port)
}

fn is_splash_url(url: &Url) -> bool {
    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
}

fn load_handoff(runtime: &Path, port: u16, nonce: &str) -> Option<PendingHandoff> {
    if nonce.is_empty() || runtime.join("app-handoff.imported").exists() {
        return None;
    }
    let path = runtime.join("app-handoff.json");
    if fs::metadata(&path).ok()?.len() > MAX_HANDOFF_BYTES {
        return None;
    }
    let handoff: HandoffFile = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let entries = handoff.entries.as_object()?;
    if entries
        .iter()
        .any(|(key, value)| !key.starts_with("turkify") || !value.is_string())
    {
        return None;
    }
    let entries_json = serde_json::to_string(entries).ok()?;
    let origin = serde_json::to_string(&format!("http://localhost:{port}")).ok()?;
    let marker = serde_json::to_string(HANDOFF_MARKER_KEY).ok()?;
    let expected = serde_json::to_string(nonce).ok()?;
    // The native side verifies the server before navigating here. This guard
    // repeats the check in the page so a foreign service on the same port can
    // never receive the handoff localStorage values.
    let script = format!(
        "try {{ const expected = {expected}; const verified = (() => {{ try {{ const xhr = new XMLHttpRequest(); xhr.open('GET', '/api/server', false); xhr.setRequestHeader('X-Turkify-Client', '1'); xhr.send(null); if (xhr.status !== 200) return false; const body = JSON.parse(xhr.responseText); return !!body && body.instance === expected; }} catch {{ return false; }} }})(); if (location.origin === {origin} && verified && !localStorage.getItem({marker})) {{ const entries = {entries_json}; for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v); localStorage.setItem({marker}, String(Date.now())); }} }} catch {{}}"
    );
    Some(PendingHandoff { script })
}

fn wait_for_splash_ready(app: &AppHandle) {
    let state = app.state::<ShellState>();
    let started = Instant::now();
    while !state.splash_ready.load(Ordering::SeqCst) && started.elapsed() < Duration::from_secs(5) {
        thread::sleep(Duration::from_millis(100));
    }
}

fn start_or_connect(
    app: AppHandle,
    window: WebviewWindow,
    config: Config,
    argument_error: Option<String>,
    server_mode: ServerMode,
    nonce: String,
) {
    let runtime = crate::playback_api::data_dir(&config.root).join(".runtime");
    if let Some(message) = argument_error {
        show_error(&window, &runtime, &message);
        return;
    }
    let app_dir = config.root.join("app");
    if !app_dir.join("package.json").is_file() {
        show_error(&window, &runtime, &invalid_root_message(&config.root));
        return;
    }
    splash_status(&window, "Sunucu denetleniyor…");
    let port_check_started = Instant::now();
    let already_running = port_open(config.port);
    desktop_log(
        &runtime,
        &format!(
            "Açılış: port denetimi bitti ({} ms, açık={already_running})",
            port_check_started.elapsed().as_millis()
        ),
    );
    if already_running {
        let expected = read_nonempty(runtime.join("instance")).unwrap_or_else(|| nonce.clone());
        if !wait_for_server_instance(config.port, &runtime, &expected, Duration::from_secs(5)) {
            show_error(
                &window,
                &runtime,
                "Çalışan servisin Turkify kimliği doğrulanamadı. Başka bir uygulama bu portu kullanıyor olabilir.",
            );
            return;
        }
        app.state::<ShellState>().set_window_mode("attach");
        navigate_to_app(&window, &runtime, config.port, &expected);
        return;
    }

    if launcher_lock_active(&launcher_lock_dir(&config.root, &runtime)) {
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(60) {
            splash_status(
                &window,
                &format!(
                    "Başka bir başlatıcı bekleniyor… ({} sn)",
                    started.elapsed().as_secs()
                ),
            );
            if port_open(config.port) {
                let expected =
                    read_nonempty(runtime.join("instance")).unwrap_or_else(|| nonce.clone());
                if !wait_for_server_instance(config.port, &runtime, &expected, Duration::from_secs(5)) {
                    show_error(
                        &window,
                        &runtime,
                        "Başlatılan servisin Turkify kimliği doğrulanamadı.",
                    );
                    return;
                }
                app.state::<ShellState>().set_window_mode("attach");
                navigate_to_app(&window, &runtime, config.port, &expected);
                return;
            }
            thread::sleep(Duration::from_secs(1));
        }
        let _ = fs::remove_file(launcher_lock_dir(&config.root, &runtime).join("launcher.lock"));
    }

    if let Err(error) = fs::create_dir_all(&runtime)
        .and_then(|_| write_own_lock(&app))
        .and_then(|_| start_server(&app, &window, &config, server_mode))
    {
        app.state::<ShellState>().cleanup();
        show_server_error(&window, &runtime, &error.to_string());
        return;
    }
    app.state::<ShellState>()
        .set_window_mode(server_mode.as_str());
    if server_mode == ServerMode::Dev {
        app.state::<ShellState>().release_lock();
    }
    if !wait_for_server_instance(config.port, &runtime, &nonce, Duration::from_secs(15)) {
        show_server_error(&window, &runtime, "Sunucu kimlik doğrulaması başarısız.");
        return;
    }
    navigate_to_app(&window, &runtime, config.port, &nonce);
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_millis(100),
    )
    .is_ok()
}

fn new_launch_nonce() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Identity the server must echo for this launch. A launcher that already
/// started the server owns the existing ticket; otherwise this process mints
/// a fresh per-launch nonce and exports it to the server it starts.
fn prepare_launch_identity(root: &Path, runtime: &Path, port: u16) -> String {
    let ticket = runtime.join("instance");
    if (port_open(port) || launcher_lock_active(&launcher_lock_dir(root, runtime))) && ticket.is_file() {
        if let Some(existing) = read_nonempty(ticket) {
            return existing;
        }
    }
    let nonce = new_launch_nonce();
    let _ = fs::create_dir_all(runtime);
    let _ = fs::write(runtime.join("instance"), &nonce);
    nonce
}

fn build_server_instance_request(port: u16, lan_token: Option<&str>) -> String {
    let cookie = lan_token
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|token| format!("Cookie: turkify_lan={token}\r\n"))
        .unwrap_or_default();
    format!(
        "GET /api/server HTTP/1.1\r\nHost: localhost:{port}\r\nX-Turkify-Client: 1\r\n{cookie}Connection: close\r\n\r\n"
    )
}

fn active_lan_token(runtime: &Path) -> Option<String> {
    env::var("TURKIFY_LAN_TOKEN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| read_nonempty(runtime.join("lan-token")))
}

fn fetch_server_instance(port: u16, runtime: &Path, timeout: Duration) -> Option<String> {
    let mut stream = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        timeout,
    )
    .ok()?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let lan_token = active_lan_token(runtime);
    let request = build_server_instance_request(port, lan_token.as_deref());
    stream.write_all(request.as_bytes()).ok()?;
    let mut response = Vec::new();
    stream.take(64 * 1024).read_to_end(&mut response).ok()?;
    let text = String::from_utf8_lossy(&response);
    let first_line = text.lines().next()?;
    if !first_line.split_whitespace().nth(1).is_some_and(|status| status == "200") {
        return None;
    }
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    let body: serde_json::Value = serde_json::from_str(&text[start..=end]).ok()?;
    body.get("instance")?
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn wait_for_server_instance(port: u16, runtime: &Path, expected: &str, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if fetch_server_instance(port, runtime, Duration::from_millis(750)).as_deref()
            == Some(expected)
        {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(150));
    }
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn launcher_lock_active(runtime: &Path) -> bool {
    let Ok(contents) = fs::read_to_string(runtime.join("launcher.lock")) else {
        return false;
    };
    let mut parts = contents.split_whitespace();
    let Some(timestamp) = parts.next().and_then(|value| value.parse::<u64>().ok()) else {
        return false;
    };
    let Some(pid) = parts.next().and_then(|value| value.parse::<u32>().ok()) else {
        return false;
    };
    let Some(name) = process_name_if_alive(pid) else {
        return false;
    };
    let fresh = unix_seconds().saturating_sub(timestamp) <= 90;
    #[cfg(windows)]
    let launcher_process = matches!(
        name.trim_end_matches(".exe"),
        "cmd" | "powershell" | "pwsh" | "node"
    );
    #[cfg(unix)]
    let launcher_process = matches!(name.as_str(), "node" | "python" | "python3" | "bash" | "sh");
    fresh || launcher_process
}

fn write_own_lock(app: &AppHandle) -> io::Result<()> {
    let state = app.state::<ShellState>();
    // Windows keeps the lock next to Launcher.bat in <root>/.runtime, which
    // may not exist yet when only the desktop binary has been run.
    if let Some(dir) = state.lock_path.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(
        &state.lock_path,
        format!("{} {}", unix_seconds(), state.pid),
    )?;
    state.lock_written();
    Ok(())
}

fn remove_lock_if_pid(path: &Path, pid: u32) {
    let owned = fs::read_to_string(path).ok().and_then(|contents| {
        contents
            .split_whitespace()
            .nth(1)
            .and_then(|value| value.parse::<u32>().ok())
    }) == Some(pid);
    if owned {
        let _ = fs::remove_file(path);
    }
}

fn spawn_next(
    app: &AppHandle,
    app_dir: &Path,
    runtime: &Path,
    server_mode: ServerMode,
    next_port: u16,
) -> io::Result<Child> {
    let state = app.state::<ShellState>();
    let _spawn = state.next_spawn.lock().unwrap();
    if state.closed.load(Ordering::SeqCst) {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "Kabuk kapanıyor; Next başlatılmadı.",
        ));
    }
    state.ensure_job(app_dir)?;
    let stdout = File::create(runtime.join("server.log"))?;
    let stderr = File::create(runtime.join("server.err.log"))?;
    let next = app_dir
        .join("node_modules")
        .join("next")
        .join("dist")
        .join("bin")
        .join("next");
    let next_mode = match server_mode {
        ServerMode::Prod => "start",
        ServerMode::Dev => "dev",
    };
    let mut command = Command::new(NODE_COMMAND);
    command
        .arg(next)
        .arg(next_mode)
        .arg("--hostname")
        .arg("127.0.0.1")
        .arg("--port")
        .arg(next_port.to_string())
        .current_dir(app_dir)
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr));
    configure_server_command(&mut command, app_dir)?;
    if next_mode == "start" {
        command.env("NODE_ENV", "production");
    }
    desktop_log(runtime, "Açılış: Next süreci başlatılıyor");
    let mut child = command.spawn()?;
    desktop_log(runtime, "Açılış: Next süreci başlatıldı");
    if let Err(error) = state.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child)
}

fn static_bundle_ready(app_dir: &Path) -> bool {
    app_dir.join("dist-desktop").join("index.html").is_file()
}

fn start_prod_static(app: &AppHandle, config: &Config) -> io::Result<()> {
    let app_dir = config.root.join("app");
    let runtime = crate::playback_api::data_dir(&config.root).join(".runtime");
    let state = app.state::<ShellState>();
    state.ensure_job(&app_dir)?;
    if !static_bundle_ready(&app_dir) {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!(
                "Statik arayüz paketi bulunamadı ({}). AUTO artık Node/Next çalıştırmıyor; paket app\\dist-desktop\\index.html ile yeniden kurulmalı.",
                app_dir.join("dist-desktop").join("index.html").display()
            ),
        ));
    }
    crate::migration::migrate_old_data(&config.root)?;
    let (shutdown, receiver) = tokio::sync::watch::channel(false);
    *state.front_shutdown.lock().unwrap() = Some(shutdown);
    desktop_log(&runtime, "Açılış: ön sunucu başlatılıyor");
    let stop_app = app.clone();
    let stop: Arc<dyn Fn() + Send + Sync> = Arc::new(move || stop_app.exit(0));
    proxy::start_front_server(
        app.clone(),
        runtime.clone(),
        config.root.clone(),
        config.port,
        receiver,
        state.transfer.clone(),
        Some(stop),
    )?;
    desktop_log(&runtime, "Açılış: ön sunucu dinlemede");
    state.release_lock();
    desktop_log(&runtime, "Açılış: Node/Next'siz AUTO; statik arayüz hazır");
    Ok(())
}

fn start_dev_server(app: &AppHandle, window: &WebviewWindow, config: &Config) -> io::Result<()> {
    let app_dir = config.root.join("app");
    let runtime = crate::playback_api::data_dir(&config.root).join(".runtime");
    let state = app.state::<ShellState>();
    state.ensure_job(&app_dir)?;
    refresh_turbopack_cache(&app_dir, &runtime, ServerMode::Dev)?;
    if !app_dir.join("node_modules").is_dir() {
        splash_status(window, "Bağımlılıklar kuruluyor…");
        install_dependencies(&app_dir, &runtime, &state)?;
        refresh_turbopack_cache(&app_dir, &runtime, ServerMode::Dev)?;
    }
    if config.build {
        run_next_build(&app_dir, &runtime, &state, window)?;
        if desktop_build_available(&app_dir) {
            run_desktop_build(&app_dir, &runtime, &state, window)?;
        } else {
            desktop_log(
                &runtime,
                "desktop:build betiği yok; statik arayüz üretilemedi, Next arayüzü kullanılacak.",
            );
        }
    }
    let next_port = config.port;
    let mut child = spawn_next(app, &app_dir, &runtime, ServerMode::Dev, next_port)?;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(90) {
        splash_status(
            window,
            &format!(
                "Sunucu başlatılıyor… ({} / 90 sn)",
                started.elapsed().as_secs()
            ),
        );
        if port_open(next_port) {
            desktop_log(&runtime, "Açılış: Next portu hazır");
            app.state::<ShellState>().retain_dev_child(child);
            return Ok(());
        }
        if let Some(status) = child.try_wait()? {
            return Err(io::Error::new(
                io::ErrorKind::Other,
                format!("Next.js sunucusu {status} ile kapandı."),
            ));
        }
        thread::sleep(Duration::from_secs(1));
    }
    let _ = child.kill();
    let _ = child.wait();
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "Sunucu 90 saniye içinde açılmadı.",
    ))
}

fn start_server(
    app: &AppHandle,
    window: &WebviewWindow,
    config: &Config,
    server_mode: ServerMode,
) -> io::Result<()> {
    match server_mode {
        ServerMode::Prod => start_prod_static(app, config),
        ServerMode::Dev => start_dev_server(app, window, config),
    }
}

fn refresh_turbopack_cache(
    app_dir: &Path,
    runtime: &Path,
    server_mode: ServerMode,
) -> io::Result<()> {
    let package = app_dir
        .join("node_modules")
        .join("next")
        .join("package.json");
    if !package.is_file() {
        return Ok(());
    }
    let value: serde_json::Value = serde_json::from_slice(&fs::read(package)?)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let version = value
        .get("version")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Next.js sürümü okunamadı."))?;
    let stamp = runtime.join("next-version");
    if fs::read_to_string(&stamp).ok().as_deref().map(str::trim) != Some(version) {
        let cache = app_dir.join(".next").join("cache");
        if cache.exists() {
            fs::remove_dir_all(cache)?;
        }
        if server_mode == ServerMode::Prod {
            let build_id = app_dir.join(".next").join("BUILD_ID");
            if build_id.exists() {
                fs::remove_file(build_id)?;
            }
        }
        fs::write(stamp, version)?;
    }
    Ok(())
}

fn desktop_build_available(app_dir: &Path) -> bool {
    fs::read_to_string(app_dir.join("package.json"))
        .ok()
        .and_then(|contents| serde_json::from_str::<serde_json::Value>(&contents).ok())
        .and_then(|package| {
            package
                .get("scripts")
                .and_then(|scripts| scripts.get("desktop:build"))
                .and_then(serde_json::Value::as_str)
                .map(|command| !command.trim().is_empty())
        })
        .unwrap_or(false)
}

fn run_desktop_build(
    app_dir: &Path,
    runtime: &Path,
    state: &ShellState,
    window: &WebviewWindow,
) -> io::Result<()> {
    splash_status(window, "Turkify güncelleniyor…");
    let log = File::create(runtime.join("desktop-build.log"))?;
    let error_log = log.try_clone()?;
    let mut command = Command::new(NPM_COMMAND);
    command
        .arg("run")
        .arg("desktop:build")
        .current_dir(app_dir)
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(error_log));
    configure_server_command(&mut command, app_dir)?;
    let mut child = command.spawn()?;
    if let Err(error) = state.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    let status = child.wait()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::Other,
            format!("desktop:build {status} ile kapandı."),
        ))
    }
}

fn run_next_build(
    app_dir: &Path,
    runtime: &Path,
    state: &ShellState,
    window: &WebviewWindow,
) -> io::Result<()> {
    splash_status(window, "Derleniyor… ilk açılış bir dakika kadar sürebilir");
    let log = File::create(runtime.join("next-build.log"))?;
    let error_log = log.try_clone()?;
    let mut command = Command::new(NPM_COMMAND);
    command
        .arg("run")
        .arg("build")
        .current_dir(app_dir)
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(error_log));
    configure_server_command(&mut command, app_dir)?;
    let mut child = command.spawn()?;
    if let Err(error) = state.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    let status = child.wait()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::Other,
            format!("next build {status} ile kapandı."),
        ))
    }
}

fn install_dependencies(app_dir: &Path, runtime: &Path, state: &ShellState) -> io::Result<()> {
    let log = File::create(runtime.join("npm-install.log"))?;
    let error_log = log.try_clone()?;
    let mut command = Command::new(NPM_COMMAND);
    command
        .arg("install")
        .current_dir(app_dir)
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(error_log));
    configure_server_command(&mut command, app_dir)?;
    let mut child = command.spawn()?;
    if let Err(error) = state.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    let status = child.wait()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::Other,
            format!("npm install {status} ile kapandı."),
        ))
    }
}

fn configure_server_command(command: &mut Command, app_dir: &Path) -> io::Result<()> {
    command.env("PATH", path_with_bin(app_dir));
    // NODE_ENV is set only for the production Next server (spawn_next), never
    // for npm install/build or the dev server; an inherited value would make
    // npm skip devDependencies.
    command.env_remove("NODE_ENV");
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    #[cfg(unix)]
    {
        let root = app_dir.parent().unwrap();
        let tools = vendor_tools_dir(root);
        let data_dir = unix_data_dir();
        fs::create_dir_all(&data_dir)?;
        command
            .env("NEXT_TELEMETRY_DISABLED", "1")
            .env("TURKIFY_PYTHON", unix_python(root))
            .env("TURKIFY_DATA_DIR", data_dir)
            .env("TURKIFY_SCRIPTS_DIR", root.join("app").join("scripts"));
        if tools.is_dir() {
            command.env("TURKIFY_TOOLS_DIR", tools);
        }
        unix_proc::configure_command(command);
    }
    Ok(())
}

#[cfg(unix)]
fn vendor_tools_dir(root: &Path) -> PathBuf {
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    root.join("vendor")
        .join(format!("{platform}-{arch}"))
        .join("bin")
}

#[cfg(unix)]
fn unix_python(root: &Path) -> PathBuf {
    let python3 = root.join(".venv").join("bin").join("python3");
    if python3.is_file() {
        python3
    } else {
        root.join(".venv").join("bin").join("python")
    }
}

#[cfg(unix)]
fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

#[cfg(target_os = "linux")]
fn unix_data_dir() -> PathBuf {
    env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".local").join("share"))
        .join("Turkify")
}

#[cfg(target_os = "macos")]
fn unix_data_dir() -> PathBuf {
    crate::macos_paths::data_dir(
        &home_dir(),
        env::var_os("TURKIFY_DATA_DIR")
            .map(PathBuf::from)
            .as_deref(),
    )
}

#[cfg(windows)]
fn path_with_bin(app_dir: &Path) -> OsString {
    let current = env::var_os("PATH").unwrap_or_default();
    let paths = std::iter::once(app_dir.join("node_modules").join(".bin"))
        .chain(env::split_paths(&current));
    env::join_paths(paths).unwrap_or(current)
}

#[cfg(unix)]
fn path_with_bin(app_dir: &Path) -> OsString {
    let root = app_dir.parent().unwrap();
    let current = env::var_os("PATH").unwrap_or_default();
    let tools = vendor_tools_dir(root);
    let mut paths = Vec::new();
    if tools.is_dir() {
        paths.push(tools);
    }
    paths.push(root.join(".venv").join("bin"));
    paths.push(app_dir.join("node_modules").join(".bin"));
    #[cfg(target_os = "macos")]
    for path in [
        "/opt/homebrew/bin",
        "/opt/homebrew/opt/node@22/bin",
        "/usr/local/bin",
        "/usr/local/opt/node@22/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        paths.push(PathBuf::from(path));
    }
    paths.extend(env::split_paths(&current));
    env::join_paths(paths).unwrap_or(current)
}

fn navigate_to_app(window: &WebviewWindow, runtime: &Path, port: u16, nonce: &str) {
    if !wait_for_server_instance(port, runtime, nonce, Duration::from_secs(3)) {
        show_error(
            window,
            runtime,
            "Sunucu kimliği doğrulanamadı; bağlantı ve eşleştirme bilgileri gönderilmedi.",
        );
        return;
    }
    splash_status(window, "Uygulama açılıyor…");
    let root = format!("http://localhost:{port}/");
    let mut target = root.clone();
    let lan = read_nonempty(runtime.join("lan-token"));
    let host = read_nonempty(runtime.join("host-token"));
    if let (Some(lan), Some(host)) = (lan, host) {
        let pair = format!(
            "http://localhost:{port}/api/server/pair?token={}&host={}",
            percent_encode(&lan),
            percent_encode(&host)
        );
        if pair_returns_redirect(&pair, port) {
            target = pair;
        }
    }
    match Url::parse(&target).or_else(|_| Url::parse(&root)) {
        Ok(url) => {
            desktop_log(runtime, "Açılış: arayüze geçiş istendi");
            let _ = window.navigate(url);
        }
        Err(error) => show_error(window, runtime, &format!("Uygulama adresi oluşturulamadı: {error}")),
    }
}

fn read_nonempty(path: PathBuf) -> Option<String> {
    fs::read_to_string(path)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn percent_encode(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn pair_returns_redirect(url: &str, port: u16) -> bool {
    let Some(path) = Url::parse(url)
        .ok()
        .map(|url| format!("{}?{}", url.path(), url.query().unwrap_or_default()))
    else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_secs(5),
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let request =
        format!("GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = Vec::new();
    if stream.take(4096).read_to_end(&mut response).is_err() {
        return false;
    }
    let first_line = String::from_utf8_lossy(&response);
    first_line
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|status| status.parse::<u16>().ok())
        .map(|status| (300..400).contains(&status))
        .unwrap_or(false)
}

fn splash_status(window: &WebviewWindow, message: &str) {
    let status = if message.to_lowercase().contains("derlen") || message.contains("Bağımlılıklar")
    {
        "Turkify güncelleniyor…"
    } else {
        ""
    };
    if let Ok(status) = serde_json::to_string(status) {
        let _ = window.eval(format!(
            "window.turkifySplash && window.turkifySplash.status({status});"
        ));
    }
}

fn show_error(window: &WebviewWindow, runtime: &Path, message: &str) {
    wait_for_splash_ready(&window.app_handle());
    let message = format!(
        "{message}\n\nAyrıntılar: {}",
        runtime.join("desktop.log").display()
    );
    if let Ok(message) = serde_json::to_string(&message) {
        let _ = window.eval(format!(
            "window.turkifySplash && window.turkifySplash.error({message});"
        ));
    }
}

fn show_server_error(window: &WebviewWindow, runtime: &Path, message: &str) {
    desktop_log(
        runtime,
        &format!(
            "{message}\n\nserver.log (son 15 satır):\n{}\n\nserver.err.log (son 15 satır):\n{}",
            log_tail(&runtime.join("server.log")),
            log_tail(&runtime.join("server.err.log"))
        ),
    );
    show_error(window, runtime, message);
}

pub fn desktop_log(runtime: &Path, message: &str) {
    let _guard = DESKTOP_LOG_LOCK.lock().unwrap();
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(runtime.join("desktop.log"))
    {
        let _ = writeln!(
            file,
            "{} {message}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        );
    }
}

fn log_tail(path: &Path) -> String {
    let Ok(contents) = fs::read_to_string(path) else {
        return "(dosya yok)".to_string();
    };
    let lines: Vec<&str> = contents.lines().collect();
    lines[lines.len().saturating_sub(15)..].join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arguments(values: &[&str]) -> Vec<OsString> {
        values.iter().map(|value| OsString::from(*value)).collect()
    }

    fn test_config(root: PathBuf) -> Config {
        Config {
            root,
            port: 3410,
            mode: None,
            build: false,
        }
    }

    fn test_root(name: &str) -> PathBuf {
        let root = env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("mode-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn test_app(name: &str) -> (PathBuf, PathBuf, PathBuf) {
        let root = test_root(name);
        let app_dir = root.join("app");
        let runtime = root.join(".runtime");
        fs::create_dir_all(app_dir.join("src")).unwrap();
        fs::create_dir_all(app_dir.join("public")).unwrap();
        fs::create_dir_all(app_dir.join(".next")).unwrap();
        fs::create_dir_all(app_dir.join("node_modules").join("next")).unwrap();
        fs::create_dir_all(&runtime).unwrap();
        fs::write(
            app_dir.join("package.json"),
            r#"{"scripts":{"dev":"next dev --hostname 127.0.0.1 --port 3402"}}"#,
        )
        .unwrap();
        fs::write(app_dir.join("package-lock.json"), "{}").unwrap();
        fs::write(app_dir.join("tsconfig.json"), "{}").unwrap();
        fs::write(app_dir.join("next.config.ts"), "export default {};").unwrap();
        fs::write(app_dir.join("src").join("index.ts"), "export const a = 1;").unwrap();
        fs::write(app_dir.join("public").join("logo.png"), "logo").unwrap();
        fs::write(app_dir.join(".next").join("BUILD_ID"), "build").unwrap();
        fs::write(
            app_dir
                .join("node_modules")
                .join("next")
                .join("package.json"),
            r#"{"version":"16.4.6"}"#,
        )
        .unwrap();
        (root, app_dir, runtime)
    }

    #[test]
    fn parses_mode_and_build_arguments() {
        let config = parse_args_from(
            arguments(&[
                "--mode",
                "prod",
                "--build",
                "--root",
                "test-root",
                "--port",
                "3410",
            ]),
            PathBuf::from("default-root"),
        )
        .unwrap();
        assert_eq!(config.mode, Some(Mode::Prod));
        assert!(config.build);
        assert_eq!(config.root, PathBuf::from("test-root"));
        assert_eq!(config.port, 3410);

        let automatic =
            parse_args_from(arguments(&["--mode", "auto"]), PathBuf::from("root")).unwrap();
        assert_eq!(automatic.mode, Some(Mode::Auto));
        assert!(!automatic.build);
    }

    #[test]
    fn rejects_an_unknown_mode() {
        let error =
            parse_args_from(arguments(&["--mode", "foo"]), PathBuf::from("root")).unwrap_err();
        assert!(error.contains("Geçersiz mod: foo"));
    }

    #[test]
    fn reads_the_persistent_desktop_mode() {
        let root = test_root("preference");
        let runtime = root.join(".runtime");
        fs::create_dir_all(&runtime).unwrap();
        let preference = runtime.join("desktop-mode");

        fs::write(&preference, " PrOd \r\n").unwrap();
        assert_eq!(read_desktop_mode(&root), Mode::Prod);
        assert_eq!(requested_mode(&test_config(root.clone())), Mode::Prod);

        fs::write(&preference, "dev\n").unwrap();
        assert_eq!(read_desktop_mode(&root), Mode::Dev);

        fs::write(&preference, "invalid").unwrap();
        assert_eq!(read_desktop_mode(&root), Mode::Auto);

        let mut explicit = test_config(root.clone());
        explicit.mode = Some(Mode::Auto);
        fs::write(&preference, "prod").unwrap();
        assert_eq!(requested_mode(&explicit), Mode::Auto);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn missing_or_invalid_preference_defaults_to_auto() {
        let root = test_root("missing");
        assert_eq!(read_desktop_mode(&root), Mode::Auto);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn selects_dev_or_prod_from_the_requested_mode_and_build_id() {
        assert_eq!(select_server_mode(Mode::Auto, false), ServerMode::Prod);
        assert_eq!(select_server_mode(Mode::Auto, true), ServerMode::Prod);
        assert_eq!(select_server_mode(Mode::Prod, false), ServerMode::Prod);
        assert_eq!(select_server_mode(Mode::Prod, true), ServerMode::Prod);
        assert_eq!(select_server_mode(Mode::Dev, false), ServerMode::Dev);
        assert_eq!(select_server_mode(Mode::Dev, true), ServerMode::Dev);
    }

    #[test]
    fn auto_uses_static_bundle_without_node_checks() {
        let (root, app_dir, _runtime) = test_app("auto-static");
        assert!(!static_bundle_ready(&app_dir));
        assert_eq!(select_server_mode(Mode::Auto, false), ServerMode::Prod);

        fs::create_dir_all(app_dir.join("dist-desktop")).unwrap();
        fs::write(app_dir.join("dist-desktop").join("index.html"), "app").unwrap();
        assert!(static_bundle_ready(&app_dir));

        // AUTO artık node_modules, BUILD_ID veya Next sürümü aramaz; seçim değişmez.
        fs::remove_dir_all(app_dir.join("node_modules")).unwrap();
        fs::remove_dir_all(app_dir.join(".next")).unwrap();
        assert_eq!(select_server_mode(Mode::Auto, false), ServerMode::Prod);
        assert!(static_bundle_ready(&app_dir));
        assert_eq!(select_server_mode(Mode::Dev, false), ServerMode::Dev);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn partial_profile_cleanup_reports_failure_and_keeps_pending() {
        let root = test_root("pending-delete-partial");
        let first = root.join("profile-a");
        let blocked = root.join("profile-b");
        let third = root.join("profile-c");
        fs::create_dir_all(&first).unwrap();
        fs::write(first.join("old"), b"old").unwrap();
        fs::write(&blocked, b"not-a-directory").unwrap();
        fs::create_dir_all(&third).unwrap();
        fs::write(third.join("old"), b"old").unwrap();
        fs::write(root.join("data-delete-pending.json"), b"{}").unwrap();

        let result =
            clear_pending_webview_profiles(&root, &[first.clone(), blocked.clone(), third.clone()]);
        assert!(result.is_err());
        assert!(!first.exists());
        assert!(blocked.is_file());
        assert!(!third.exists());
        assert!(root.join("data-delete-pending.json").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn pending_webview_cleanup_is_honest() {
        let root = test_root("pending-delete");
        fs::create_dir_all(root.join("webview2-app")).unwrap();
        fs::write(root.join("webview2-app").join("locked.txt"), b"old").unwrap();
        fs::write(root.join("data-delete-pending.json"), b"{}").unwrap();
        let handle = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(root.join("webview2-app").join("locked.txt"))
                .unwrap()
        };

        let result = clear_pending_webview_profile(&root);

        assert!(result.is_err());
        assert!(root.join("data-delete-pending.json").is_file());
        drop(handle);

        clear_pending_webview_profile(&root).unwrap();
        assert!(!root.join("webview2-app").join("locked.txt").exists());
        assert!(!root.join("data-delete-pending.json").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn pending_webkit_cleanup_is_honest() {
        let root = test_root("pending-delete-unix");
        let target = root.join("webview2-app");
        fs::write(&target, b"not-a-directory").unwrap();
        fs::write(root.join("data-delete-pending.json"), b"{}").unwrap();
        let result = clear_pending_webview_profiles(&root, std::slice::from_ref(&target));
        assert!(result.is_err());
        assert!(root.join("data-delete-pending.json").is_file());
        fs::remove_file(&target).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("old.txt"), b"old").unwrap();
        clear_pending_webview_profiles(&root, std::slice::from_ref(&target)).unwrap();
        assert!(!target.join("old.txt").exists());
        assert!(!root.join("data-delete-pending.json").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn launcher_lock_location_matches_the_batch_launcher_on_windows() {
        let root = Path::new("/install/turkify");
        let runtime = Path::new("/data/.runtime");
        let dir = launcher_lock_dir(root, runtime);
        #[cfg(windows)]
        assert_eq!(dir, root.join(".runtime"));
        #[cfg(not(windows))]
        assert_eq!(dir, runtime.to_path_buf());
    }
    #[test]
    fn packaged_linux_resources_under_usr_lib_are_discovered() {
        let base = test_root("packaged-resources");
        let bin = base.join("usr").join("bin");
        let resources = base.join("usr").join("lib").join("Turkify");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(resources.join("app")).unwrap();
        fs::write(resources.join("app").join("package.json"), "{}").unwrap();
        let root_text = bin.to_string_lossy().to_string();
        let config =
            parse_args_from(arguments(&["--root", &root_text]), PathBuf::from("default")).unwrap();
        assert_eq!(config.root, resources);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn packaged_macos_resources_under_contents_resources_are_discovered() {
        let base = test_root("packaged-macos-resources");
        let macos_bin = base.join("Turkify.app").join("Contents").join("MacOS");
        let resources = base.join("Turkify.app").join("Contents").join("Resources");
        fs::create_dir_all(&macos_bin).unwrap();
        fs::create_dir_all(resources.join("app")).unwrap();
        fs::write(resources.join("app").join("package.json"), "{}").unwrap();
        let root_text = macos_bin.to_string_lossy().to_string();
        let config =
            parse_args_from(arguments(&["--root", &root_text]), PathBuf::from("default")).unwrap();
        assert_eq!(config.root, resources);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn default_port_comes_from_the_package_dev_script() {
        let (root, _app_dir, _runtime) = test_app("port");
        let root_text = root.to_string_lossy().to_string();
        let config =
            parse_args_from(arguments(&["--root", &root_text]), PathBuf::from("default")).unwrap();
        assert_eq!(config.port, 3402);

        let explicit = parse_args_from(
            arguments(&["--root", &root_text, "--port", "3410"]),
            PathBuf::from("default"),
        )
        .unwrap();
        assert_eq!(explicit.port, 3410);
        assert_eq!(default_port(&PathBuf::from("missing")), 3402);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn server_instance_probe_carries_client_header_and_optional_lan_cookie() {
        let local = build_server_instance_request(3402, None);
        assert!(local.contains("GET /api/server HTTP/1.1\r\n"));
        assert!(local.contains("Host: localhost:3402\r\n"));
        assert!(local.contains("X-Turkify-Client: 1\r\n"));
        assert!(!local.contains("Cookie: turkify_lan="));

        let lan = build_server_instance_request(3402, Some("secret-token"));
        assert!(lan.contains("X-Turkify-Client: 1\r\n"));
        assert!(lan.contains("Cookie: turkify_lan=secret-token\r\n"));
    }
}
