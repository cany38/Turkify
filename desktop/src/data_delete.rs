use std::env;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;

pub(crate) const PROFILE_DELETE_MAX_ATTEMPTS: u32 = 3;
pub(crate) const PROFILE_DELETE_RETRY_BASE_MS: u64 = 60_000;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Skip {
    pub path: PathBuf,
    pub reason: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PathType {
    File,
    Tree,
}

#[derive(Clone, Debug)]
pub(crate) enum TargetKind {
    Entries {
        names: Vec<String>,
        prefixes: Vec<String>,
        except: Vec<String>,
    },
    Path(PathType),
    RemixFiles,
}

#[derive(Clone, Debug)]
pub(crate) struct DeleteTarget {
    pub kind: TargetKind,
    pub path: PathBuf,
    pub roots: Vec<PathBuf>,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfileDeleteState {
    pub phase: String,
    pub paths: Vec<String>,
    pub attempts: u32,
    pub last_error: Option<String>,
    pub next_retry_at: Option<u64>,
    pub updated_at: u64,
}

impl ProfileDeleteState {
    fn idle(now: u64) -> Self {
        Self {
            phase: "idle".into(),
            paths: Vec::new(),
            attempts: 0,
            last_error: None,
            next_retry_at: None,
            updated_at: now,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct DeletePlan {
    pub targets: Vec<DeleteTarget>,
    pub preserved: Vec<Skip>,
    pub rejected: Vec<Skip>,
    pub profile_dirs: Vec<PathBuf>,
    pub profile_state: ProfileDeleteState,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Failure {
    pub path: PathBuf,
    pub error: String,
}

#[derive(Clone, Debug)]
pub(crate) struct DeleteResult {
    pub ok: bool,
    pub deleted: Vec<String>,
    pub preserved: Vec<Skip>,
    pub rejected: Vec<Skip>,
    pub failures: Vec<Failure>,
    pub profile_dirs: Vec<PathBuf>,
    pub profile_state: ProfileDeleteState,
}

pub(crate) struct DeletePlanInput<'a> {
    pub root: &'a Path,
    pub data_root: &'a Path,
    pub musics: &'a Path,
    pub home: &'a Path,
    pub download_dir: Option<&'a Path>,
    pub cookies_override: Option<&'a Path>,
    pub migration_sources: Vec<PathBuf>,
    pub profile_dirs: Vec<PathBuf>,
    pub now: u64,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn normalize_path(path: &Path) -> Option<PathBuf> {
    if path.as_os_str().is_empty() || !path.is_absolute() {
        return None;
    }
    let text = path.to_string_lossy();
    if text.starts_with("\\\\") || text.starts_with("//") {
        return None;
    }
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(Path::new(std::path::MAIN_SEPARATOR_STR)),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

fn path_key(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    let text = text.to_lowercase();
    text
}

fn same_path(left: &Path, right: &Path) -> bool {
    match (normalize_path(left), normalize_path(right)) {
        (Some(a), Some(b)) => path_key(&a) == path_key(&b),
        _ => false,
    }
}

fn is_path_inside(parent: &Path, candidate: &Path, allow_equal: bool) -> bool {
    let (Some(parent), Some(candidate)) = (normalize_path(parent), normalize_path(candidate))
    else {
        return false;
    };
    let parent_key = path_key(&parent);
    let candidate_key = path_key(&candidate);
    if parent_key == candidate_key {
        return allow_equal;
    }
    let prefix = if parent_key.ends_with('/') {
        parent_key
    } else {
        format!("{parent_key}/")
    };
    candidate_key.starts_with(&prefix)
}

fn is_safe_delete_root(path: &Path, home: Option<&Path>) -> bool {
    let Some(normalized) = normalize_path(path) else {
        return false;
    };
    let key = path_key(&normalized);
    if key == "/" || (key.len() == 3 && key.ends_with(":/")) {
        return false;
    }
    if home.is_some_and(|home| same_path(&normalized, home)) {
        return false;
    }
    let blocked = [
        "c:/windows",
        "c:/program files",
        "c:/program files (x86)",
        "c:/programdata",
        "c:/users",
        "/bin",
        "/boot",
        "/dev",
        "/etc",
        "/home",
        "/library",
        "/private",
        "/program files",
        "/program files (x86)",
        "/programdata",
        "/root",
        "/sbin",
        "/system",
        "/tmp",
        "/usr",
        "/users",
        "/var",
        "/private/tmp",
        "/windows",
    ];
    let lower = key.to_lowercase();
    !blocked
        .iter()
        .any(|entry| lower == *entry || lower == format!("{entry}/"))
}

fn child_path(parent: &Path, name: &str) -> Option<PathBuf> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('\0')
        || name.contains('/')
        || name.contains('\\')
    {
        return None;
    }
    let parent = normalize_path(parent)?;
    let joined = parent.join(name);
    is_path_inside(&parent, &joined, false).then_some(joined)
}

fn is_remix_export_file_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 240 || name.contains('\0') {
        return false;
    }
    if name.contains('/') || name.contains('\\') {
        return false;
    }
    Regex::new(
        r" \((?:Normal|Remix|Slowed \+ Reverb|Sped Up|(?:\d+(?:\.\d+)?x)(?: reverb \d+)?(?: bass \d+)?|reverb \d+(?: bass \d+)?|bass \d+)\)(?: \(\d+\))?\.(?:wav|mp3|m4a)$",
    )
    .map(|regex| regex.is_match(name))
    .unwrap_or(false)
}

fn default_profile_dirs(data_root: &Path, home: &Path) -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let _ = data_root;
        return crate::macos_paths::webkit_profile_dirs(home, "com.cany38.turkify.desktop");
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = home;
        vec![data_root.join(".runtime").join("webview2-app")]
    }
}

fn migration_candidates(home: &Path) -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    let names = ["turkify mac", "Turkify"];
    #[cfg(not(target_os = "macos"))]
    let names = ["Turkify"];
    let mut out = Vec::new();
    for folder in ["Desktop", "Downloads", "Documents"] {
        for name in names {
            if let Some(path) = child_path(&home.join(folder), name) {
                out.push(path);
            }
        }
    }
    out
}

fn add_target(targets: &mut Vec<DeleteTarget>, target: DeleteTarget) {
    let duplicate = targets.iter().any(|entry| {
        entry.path == target.path
            && std::mem::discriminant(&entry.kind) == std::mem::discriminant(&target.kind)
    });
    if !duplicate {
        targets.push(target);
    }
}

pub(crate) fn plan_data_deletion(input: DeletePlanInput<'_>) -> DeletePlan {
    let mut targets = Vec::new();
    let mut preserved = Vec::new();
    let mut rejected = Vec::new();

    let root = normalize_path(input.root);
    let data_root = normalize_path(input.data_root);
    let home = normalize_path(input.home);
    let musics = normalize_path(input.musics);
    let safe_data_root = data_root
        .as_ref()
        .filter(|path| is_safe_delete_root(path, home.as_deref()))
        .cloned();

    if let Some(root) = &root {
        preserved.push(Skip {
            path: root.clone(),
            reason: "install-folder".into(),
        });
    }
    if let Some(data) = &data_root {
        if safe_data_root.is_none() {
            rejected.push(Skip {
                path: data.clone(),
                reason: "unsafe-data-root".into(),
            });
        }
    }

    if let Some(data) = &safe_data_root {
        if let Some(cookies) = child_path(data, "cookies.txt") {
            add_target(
                &mut targets,
                DeleteTarget {
                    kind: TargetKind::Path(PathType::File),
                    path: cookies,
                    roots: vec![data.clone()],
                    reason: "cookies".into(),
                },
            );
        }
        add_target(
            &mut targets,
            DeleteTarget {
                kind: TargetKind::Entries {
                    names: vec!["ui-key.bin".into(), "Musics".into()],
                    prefixes: vec![".turkify-".into()],
                    except: Vec::new(),
                },
                path: data.clone(),
                roots: vec![data.clone()],
                reason: "app-data".into(),
            },
        );
        if let Some(runtime) = child_path(data, ".runtime") {
            add_target(
                &mut targets,
                DeleteTarget {
                    kind: TargetKind::Entries {
                        names: Vec::new(),
                        prefixes: Vec::new(),
                        except: vec!["webview2-app".into()],
                    },
                    path: runtime,
                    roots: vec![data.clone()],
                    reason: "app-data".into(),
                },
            );
        }
        if let Some(custom) = input.cookies_override.and_then(normalize_path) {
            if is_path_inside(data, &custom, false) {
                add_target(
                    &mut targets,
                    DeleteTarget {
                        kind: TargetKind::Path(PathType::File),
                        path: custom,
                        roots: vec![data.clone()],
                        reason: "cookies".into(),
                    },
                );
            } else {
                preserved.push(Skip {
                    path: custom,
                    reason: "cookies-outside-data".into(),
                });
            }
        }
    }

    if let Some(musics) = &musics {
        let parent = musics.parent().map(Path::to_path_buf);
        match parent {
            Some(parent)
                if is_safe_delete_root(&parent, home.as_deref())
                    && is_path_inside(&parent, musics, false) =>
            {
                add_target(
                    &mut targets,
                    DeleteTarget {
                        kind: TargetKind::Path(PathType::Tree),
                        path: musics.clone(),
                        roots: vec![parent],
                        reason: "app-media".into(),
                    },
                );
            }
            _ => preserved.push(Skip {
                path: musics.clone(),
                reason: "user-media".into(),
            }),
        }
    }

    if let Some(download) = input.download_dir.and_then(normalize_path) {
        let inside_app = root
            .as_ref()
            .is_some_and(|root| is_path_inside(root, &download, true));
        if !is_safe_delete_root(&download, home.as_deref()) || inside_app {
            rejected.push(Skip {
                path: download,
                reason: "unsafe-download-root".into(),
            });
        } else {
            add_target(
                &mut targets,
                DeleteTarget {
                    kind: TargetKind::RemixFiles,
                    path: download.clone(),
                    roots: vec![download],
                    reason: "remix-export".into(),
                },
            );
        }
    }

    let mut seen_sources: Vec<PathBuf> = Vec::new();
    for raw in input
        .migration_sources
        .into_iter()
        .chain(migration_candidates(input.home))
    {
        let Some(source) = normalize_path(&raw) else {
            rejected.push(Skip {
                path: raw,
                reason: "invalid-migration-source".into(),
            });
            continue;
        };
        if seen_sources.iter().any(|seen| same_path(seen, &source)) {
            continue;
        }
        seen_sources.push(source.clone());
        if let Some(root) = &root {
            if same_path(&source, root)
                || is_path_inside(&source, root, false)
                || is_path_inside(root, &source, false)
            {
                preserved.push(Skip {
                    path: source,
                    reason: "install-folder".into(),
                });
                continue;
            }
        }
        if let Some(data) = &safe_data_root {
            if same_path(&source, data)
                || is_path_inside(&source, data, false)
                || is_path_inside(data, &source, false)
            {
                preserved.push(Skip {
                    path: source,
                    reason: "data-folder".into(),
                });
                continue;
            }
        }
        let inside_home = home
            .as_ref()
            .is_some_and(|home| is_path_inside(home, &source, false));
        if !inside_home || !is_safe_delete_root(&source, home.as_deref()) {
            rejected.push(Skip {
                path: source,
                reason: "migration-source-outside-home".into(),
            });
            continue;
        }
        let Some(home) = &home else {
            rejected.push(Skip {
                path: source,
                reason: "migration-source-outside-home".into(),
            });
            continue;
        };
        add_target(
            &mut targets,
            DeleteTarget {
                kind: TargetKind::Path(PathType::Tree),
                path: source,
                roots: vec![home.clone()],
                reason: "migration-source".into(),
            },
        );
    }

    let mut profile_dirs = Vec::new();
    let mut seen_profiles: Vec<PathBuf> = Vec::new();
    let default_profiles = match (&safe_data_root, &home) {
        (Some(data), Some(home)) => default_profile_dirs(data, home),
        _ => Vec::new(),
    };
    for raw in input.profile_dirs.into_iter().chain(default_profiles) {
        let Some(profile) = normalize_path(&raw) else {
            rejected.push(Skip {
                path: raw,
                reason: "invalid-profile-path".into(),
            });
            continue;
        };
        if seen_profiles.iter().any(|seen| same_path(seen, &profile)) {
            continue;
        }
        seen_profiles.push(profile.clone());
        let inside_data = safe_data_root
            .as_ref()
            .is_some_and(|data| is_path_inside(data, &profile, false));
        let inside_home = home
            .as_ref()
            .is_some_and(|home| is_path_inside(home, &profile, false));
        if !inside_data && !inside_home {
            rejected.push(Skip {
                path: profile,
                reason: "profile-outside-managed-roots".into(),
            });
            continue;
        }
        profile_dirs.push(profile);
    }

    let profile_state = if profile_dirs.is_empty() {
        ProfileDeleteState::idle(input.now)
    } else {
        ProfileDeleteState {
            phase: "pending".into(),
            paths: profile_dirs
                .iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
            attempts: 0,
            last_error: None,
            next_retry_at: None,
            updated_at: input.now,
        }
    };

    DeletePlan {
        targets,
        preserved,
        rejected,
        profile_dirs,
        profile_state,
    }
}

struct Inspected {
    metadata: fs::Metadata,
    is_symlink: bool,
}

fn inspect_path(root: &Path, target: &Path) -> io::Result<Option<Inspected>> {
    let root = normalize_path(root)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Geçersiz kök"))?;
    let target = normalize_path(target)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Geçersiz hedef"))?;
    if !is_path_inside(&root, &target, true) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Hedef izin verilen klasörün dışında.",
        ));
    }
    let root_meta = match fs::symlink_metadata(&root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if root_meta.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Kök klasör sembolik bağlantı.",
        ));
    }
    if !root_meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Kök klasör değil.",
        ));
    }
    let root_depth = root.components().count();
    let parts: Vec<_> = target.components().skip(root_depth).collect();
    let mut current = root;
    for (index, part) in parts.iter().enumerate() {
        current.push(part.as_os_str());
        let metadata = match fs::symlink_metadata(&current) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let last = index + 1 == parts.len();
        if metadata.file_type().is_symlink() {
            return Ok(Some(Inspected {
                metadata,
                is_symlink: true,
            }));
        }
        if !last && !metadata.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Ara yol klasör değil.",
            ));
        }
        if last {
            return Ok(Some(Inspected {
                metadata,
                is_symlink: false,
            }));
        }
    }
    Ok(Some(Inspected {
        metadata: root_meta,
        is_symlink: false,
    }))
}

fn remove_any(path: &Path, metadata: &fs::Metadata) -> io::Result<()> {
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        fs::remove_file(path)
    } else {
        fs::remove_dir_all(path)
    }
}

fn migration_source_has_app_data(source: &Path) -> bool {
    let Ok(entries) = fs::read_dir(source) else {
        return false;
    };
    let names: Vec<String> = entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    if names.iter().any(|name| {
        name == ".turkify-library.json"
            || name == ".turkify-meta.json"
            || name == ".turkify-devices.json"
    }) {
        return true;
    }
    if !names.iter().any(|name| name == "Musics") {
        return false;
    }
    let musics = source.join("Musics");
    let Ok(metadata) = fs::symlink_metadata(&musics) else {
        return false;
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return false;
    }
    fs::read_dir(musics)
        .map(|mut entries| entries.next().is_some())
        .unwrap_or(false)
}

fn entry_matches(name: &str, names: &[String], prefixes: &[String], except: &[String]) -> bool {
    if except.iter().any(|entry| entry == name) {
        return false;
    }
    if names.is_empty() && prefixes.is_empty() {
        return true;
    }
    names.iter().any(|entry| entry == name)
        || prefixes.iter().any(|prefix| name.starts_with(prefix))
}

pub(crate) fn execute_data_deletion_plan(plan: &DeletePlan) -> DeleteResult {
    let mut deleted = Vec::new();
    let mut failures = Vec::new();
    let mut preserved = plan.preserved.clone();

    for target in &plan.targets {
        let result = (|| -> io::Result<()> {
            let roots: Vec<PathBuf> = target
                .roots
                .iter()
                .filter_map(|root| normalize_path(root))
                .collect();
            let Some(root) = roots
                .iter()
                .find(|root| is_path_inside(root, &target.path, true))
                .cloned()
            else {
                failures.push(Failure {
                    path: target.path.clone(),
                    error: "İzin verilen kök bulunamadı.".into(),
                });
                return Ok(());
            };
            if !is_safe_delete_root(&root, None) {
                failures.push(Failure {
                    path: target.path.clone(),
                    error: "Güvensiz silme kökü.".into(),
                });
                return Ok(());
            }
            let Some(inspected) = inspect_path(&root, &target.path)? else {
                return Ok(());
            };
            match &target.kind {
                TargetKind::Path(path_type) => {
                    if *path_type == PathType::File
                        && inspected.metadata.is_dir()
                        && !inspected.is_symlink
                    {
                        failures.push(Failure {
                            path: target.path.clone(),
                            error: "Dosya bekleniyordu, klasör bulundu.".into(),
                        });
                        return Ok(());
                    }
                    if target.reason == "migration-source" {
                        if inspected.is_symlink || !inspected.metadata.is_dir() {
                            failures.push(Failure {
                                path: target.path.clone(),
                                error: "Eski veri klasörü gerçek klasör değil.".into(),
                            });
                            return Ok(());
                        }
                        if !migration_source_has_app_data(&target.path) {
                            preserved.push(Skip {
                                path: target.path.clone(),
                                reason: "not-app-data".into(),
                            });
                            return Ok(());
                        }
                    }
                    remove_any(&target.path, &inspected.metadata)?;
                    deleted.push(target.path.to_string_lossy().into_owned());
                }
                TargetKind::Entries { .. } | TargetKind::RemixFiles => {
                    if inspected.is_symlink || !inspected.metadata.is_dir() {
                        failures.push(Failure {
                            path: target.path.clone(),
                            error: "Hedef klasör değil veya sembolik bağlantı.".into(),
                        });
                        return Ok(());
                    }
                    let entries = fs::read_dir(&target.path)?;
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        let selected = match &target.kind {
                            TargetKind::Entries {
                                names,
                                prefixes,
                                except,
                            } => entry_matches(&name, names, prefixes, except),
                            TargetKind::RemixFiles => is_remix_export_file_name(&name),
                            TargetKind::Path(_) => false,
                        };
                        if !selected {
                            continue;
                        }
                        let Some(child) = child_path(&target.path, &name) else {
                            failures.push(Failure {
                                path: target.path.join(&name),
                                error: "Güvensiz girdi adı.".into(),
                            });
                            continue;
                        };
                        let Some(child_info) = inspect_path(&root, &child)? else {
                            continue;
                        };
                        if matches!(target.kind, TargetKind::RemixFiles)
                            && child_info.metadata.is_dir()
                            && !child_info.is_symlink
                        {
                            continue;
                        }
                        remove_any(&child, &child_info.metadata)?;
                        deleted.push(child.to_string_lossy().into_owned());
                    }
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            failures.push(Failure {
                path: target.path.clone(),
                error: error.to_string(),
            });
        }
    }

    let profile_state = plan.profile_state.clone();
    let ok = failures.is_empty()
        && plan.rejected.is_empty()
        && !profile_delete_blocks_success(&profile_state);
    DeleteResult {
        ok,
        deleted,
        preserved,
        rejected: plan.rejected.clone(),
        failures,
        profile_dirs: plan.profile_dirs.clone(),
        profile_state,
    }
}

pub(crate) fn profile_delete_blocks_success(state: &ProfileDeleteState) -> bool {
    state.phase == "retry-scheduled" || state.phase == "failed"
}

fn profile_retry_delay(attempts: u32) -> u64 {
    PROFILE_DELETE_RETRY_BASE_MS * 2u64.saturating_pow(attempts.saturating_sub(1).min(16))
}

pub(crate) fn attempt_profile_delete(
    state: &ProfileDeleteState,
    allowed_roots: &[PathBuf],
    now: u64,
) -> (ProfileDeleteState, Vec<Failure>, Vec<String>, Vec<String>) {
    let mut next = state.clone();
    next.attempts = next.attempts.saturating_add(1);
    next.updated_at = now;
    next.next_retry_at = None;

    let roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|root| normalize_path(root))
        .collect();
    let mut failures = Vec::new();
    let mut deleted = Vec::new();
    let mut missing = Vec::new();

    if next.paths.is_empty() {
        next.phase = "done".into();
        return (next, failures, deleted, missing);
    }

    for raw in &next.paths {
        let path = PathBuf::from(raw);
        let Some(root) = roots
            .iter()
            .find(|root| is_path_inside(root, &path, false))
            .cloned()
        else {
            failures.push(Failure {
                path,
                error: "Profil izin verilen kökün dışında.".into(),
            });
            continue;
        };
        match inspect_path(&root, &path) {
            Ok(None) => missing.push(raw.clone()),
            Ok(Some(inspected)) => {
                if inspected.is_symlink || !inspected.metadata.is_dir() {
                    failures.push(Failure {
                        path,
                        error: "Profil klasörü gerçek klasör değil.".into(),
                    });
                    continue;
                }
                if let Err(error) = fs::remove_dir_all(&path) {
                    failures.push(Failure {
                        path,
                        error: error.to_string(),
                    });
                    continue;
                }
                deleted.push(raw.clone());
            }
            Err(error) => failures.push(Failure {
                path,
                error: error.to_string(),
            }),
        }
    }

    if failures.is_empty() {
        next.phase = "done".into();
        next.last_error = None;
        next.next_retry_at = None;
    } else {
        let exhausted = next.attempts >= PROFILE_DELETE_MAX_ATTEMPTS;
        next.phase = if exhausted {
            "failed".into()
        } else {
            "retry-scheduled".into()
        };
        next.last_error = Some(
            failures
                .iter()
                .map(|failure| format!("{}: {}", failure.path.display(), failure.error))
                .collect::<Vec<_>>()
                .join("; ")
                .chars()
                .take(500)
                .collect(),
        );
        next.next_retry_at = if exhausted {
            None
        } else {
            Some(now.saturating_add(profile_retry_delay(next.attempts)))
        };
    }
    (next, failures, deleted, missing)
}

pub(crate) fn profile_marker_path(runtime: &Path) -> PathBuf {
    runtime.join("data-delete-pending.json")
}

pub(crate) fn write_profile_marker(runtime: &Path, state: &ProfileDeleteState) -> io::Result<()> {
    let value = json!({
        "version": 1,
        "pending": state.phase != "idle" && state.phase != "done",
        "phase": state.phase,
        "paths": state.paths,
        "attempts": state.attempts,
        "lastError": state.last_error,
        "nextRetryAt": state.next_retry_at,
        "updatedAt": state.updated_at,
    });
    fs::write(profile_marker_path(runtime), serde_json::to_vec(&value)?)
}

pub(crate) fn read_profile_marker(runtime: &Path) -> Option<ProfileDeleteState> {
    let raw = fs::read_to_string(profile_marker_path(runtime)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let record = value.as_object()?;
    let paths = record
        .get("paths")
        .and_then(|value| value.as_array())
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.as_str().map(ToOwned::to_owned))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let attempts = record
        .get("attempts")
        .and_then(|value| value.as_u64())
        .unwrap_or(0)
        .min(u32::MAX as u64) as u32;
    let last_error = record
        .get("lastError")
        .and_then(|value| value.as_str())
        .map(|value| value.chars().take(500).collect());
    let next_retry_at = record.get("nextRetryAt").and_then(|value| value.as_u64());
    let updated_at = record
        .get("updatedAt")
        .and_then(|value| value.as_u64())
        .unwrap_or(0);
    let phase = record
        .get("phase")
        .and_then(|value| value.as_str())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            if record.get("pending").and_then(|value| value.as_bool()) == Some(false) {
                "idle".into()
            } else {
                "pending".into()
            }
        });
    Some(ProfileDeleteState {
        phase,
        paths,
        attempts,
        last_error,
        next_retry_at,
        updated_at,
    })
}

pub(crate) fn clear_pending_profiles(
    runtime: &Path,
    profiles: &[PathBuf],
    allowed_roots: &[PathBuf],
    now: u64,
) -> io::Result<()> {
    let marker = profile_marker_path(runtime);
    if !marker.is_file() {
        return Ok(());
    }
    let mut state = read_profile_marker(runtime).unwrap_or(ProfileDeleteState {
        phase: "pending".into(),
        paths: Vec::new(),
        attempts: 0,
        last_error: None,
        next_retry_at: None,
        updated_at: now,
    });
    if state.phase == "idle" || state.phase == "done" {
        let _ = fs::remove_file(&marker);
        return Ok(());
    }
    if state.paths.is_empty() {
        state.paths = profiles
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect();
    }
    let (next, failures, _, _) = attempt_profile_delete(&state, allowed_roots, now);
    if failures.is_empty() {
        let _ = fs::remove_file(&marker);
        return Ok(());
    }
    write_profile_marker(runtime, &next)?;
    let message = format!(
        "WebView profili silinemedi: {}. Uygulamayı kapatıp yeniden deneyin.",
        next.last_error.as_deref().unwrap_or("bilinmeyen hata")
    );
    Err(io::Error::new(io::ErrorKind::Other, message))
}

pub(crate) fn delete_user_data(
    root: &Path,
    data_root: &Path,
    musics: &Path,
    home: &Path,
    download_dir: Option<&Path>,
    cookies_override: Option<&Path>,
    migration_sources: Vec<PathBuf>,
    profile_dirs: Vec<PathBuf>,
) -> io::Result<DeleteResult> {
    let plan = plan_data_deletion(DeletePlanInput {
        root,
        data_root,
        musics,
        home,
        download_dir,
        cookies_override,
        migration_sources,
        profile_dirs,
        now: now_ms(),
    });
    let result = execute_data_deletion_plan(&plan);
    let runtime = data_root.join(".runtime");
    fs::create_dir_all(&runtime)?;
    let migration_marker = json!({
        "version": 1,
        "deleted": true,
        "completedAt": now_ms(),
    });
    fs::write(
        runtime.join("migration-v1.json"),
        serde_json::to_vec(&migration_marker)?,
    )?;
    if !result.profile_dirs.is_empty() {
        write_profile_marker(&runtime, &result.profile_state)?;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "turkify-data-delete-{}-{name}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn path_containment_rejects_siblings_and_traversal() {
        let base = temp_dir("paths");
        let root = base.join("Turkify");
        fs::create_dir_all(&root).unwrap();
        assert!(is_path_inside(&root, &root.join("cookies.txt"), false));
        assert!(!is_path_inside(
            &root,
            &base.join("Turkify-evil").join("x"),
            false
        ));
        assert!(!is_path_inside(
            &root,
            &root.join("..").join("secret"),
            false
        ));
        assert!(!is_safe_delete_root(Path::new("/"), None));
        assert!(!is_safe_delete_root(&base, Some(&base)));
        assert!(is_safe_delete_root(&root, Some(&base)));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn remix_names_match_only_app_exports() {
        assert!(is_remix_export_file_name("Artist - Song (Normal).wav"));
        assert!(is_remix_export_file_name("Artist - Song (Sped Up) (2).mp3"));
        assert!(!is_remix_export_file_name("Artist - Song (Live).mp3"));
        assert!(!is_remix_export_file_name("../x (Normal).wav"));
    }

    #[test]
    fn plan_removes_cookies_remix_and_migration_but_preserves_downloads() {
        let base = temp_dir("scope");
        let home = base.join("home");
        let data = base.join("data");
        let app = base.join("app");
        let downloads = base.join("downloads");
        let old = home.join("Downloads").join("Turkify");
        fs::create_dir_all(data.join(".runtime")).unwrap();
        fs::create_dir_all(&app).unwrap();
        fs::create_dir_all(&downloads).unwrap();
        fs::create_dir_all(old.join("Musics")).unwrap();
        fs::write(data.join("cookies.txt"), b"secret").unwrap();
        fs::write(data.join(".turkify-library.json"), b"{}").unwrap();
        fs::write(data.join(".runtime").join("lan-token"), b"t").unwrap();
        fs::write(downloads.join("Song (Normal).wav"), b"r").unwrap();
        fs::write(downloads.join("Song (Live).mp3"), b"u").unwrap();
        fs::write(old.join(".turkify-library.json"), b"{}").unwrap();
        fs::write(old.join("Musics").join("old.mp3"), b"o").unwrap();
        fs::write(home.join("Downloads").join("holiday.jpg"), b"u").unwrap();

        let result = delete_user_data(
            &app,
            &data,
            &data.join("Musics"),
            &home,
            Some(&downloads),
            None,
            vec![old.clone()],
            Vec::new(),
        )
        .unwrap();

        assert!(result.ok, "{:?}", result.failures);
        assert!(!data.join("cookies.txt").exists());
        assert!(!data.join(".turkify-library.json").exists());
        assert!(!data.join(".runtime").join("lan-token").exists());
        assert!(!old.exists());
        assert!(!downloads.join("Song (Normal).wav").exists());
        assert!(downloads.join("Song (Live).mp3").is_file());
        assert!(home.join("Downloads").join("holiday.jpg").is_file());
        assert!(app.is_dir());
        assert!(data.join(".runtime").join("migration-v1.json").is_file());
        assert!(data
            .join(".runtime")
            .join("data-delete-pending.json")
            .is_file());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn profile_retry_state_survives_failure_and_success() {
        let base = temp_dir("profile");
        let runtime = base.join(".runtime");
        let profile = runtime.join("webview2-app");
        fs::create_dir_all(&profile).unwrap();
        fs::write(profile.join("old"), b"old").unwrap();
        let mut state = ProfileDeleteState {
            phase: "pending".into(),
            paths: vec![profile.to_string_lossy().into_owned()],
            attempts: 0,
            last_error: None,
            next_retry_at: None,
            updated_at: 0,
        };
        let allowed = vec![runtime.clone()];
        let (next, failures, _, _) = attempt_profile_delete(&state, &allowed, 1);
        assert!(failures.is_empty());
        assert_eq!(next.phase, "done");
        assert!(!profile.exists());

        state = ProfileDeleteState {
            phase: "pending".into(),
            paths: vec![base.join("outside").to_string_lossy().into_owned()],
            attempts: 0,
            last_error: None,
            next_retry_at: None,
            updated_at: 0,
        };
        let (next, failures, _, _) = attempt_profile_delete(&state, &allowed, 2);
        assert_eq!(failures.len(), 1);
        assert_eq!(next.phase, "retry-scheduled");
        assert!(next.next_retry_at.is_some());
        assert!(profile_delete_blocks_success(&next));

        write_profile_marker(&runtime, &next).unwrap();
        let restored = read_profile_marker(&runtime).unwrap();
        assert_eq!(restored.phase, "retry-scheduled");
        assert_eq!(restored.paths, next.paths);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn unsafe_migration_source_outside_home_is_rejected() {
        let base = temp_dir("unsafe");
        let home = base.join("home");
        let data = base.join("data");
        let app = base.join("app");
        let outside = base.join("outside").join("Turkify");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&app).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join(".turkify-devices.json"), b"{}").unwrap();
        let plan = plan_data_deletion(DeletePlanInput {
            root: &app,
            data_root: &data,
            musics: &data.join("Musics"),
            home: &home,
            download_dir: None,
            cookies_override: None,
            migration_sources: vec![outside.clone()],
            profile_dirs: Vec::new(),
            now: 0,
        });
        assert!(plan
            .rejected
            .iter()
            .any(|entry| entry.path == outside && entry.reason == "migration-source-outside-home"));
        let result = execute_data_deletion_plan(&plan);
        assert!(!result.ok);
        assert!(outside.join(".turkify-devices.json").is_file());
        let _ = fs::remove_dir_all(&base);
    }
}
