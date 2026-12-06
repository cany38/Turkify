use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

fn has_files(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_file() {
            // A killed migration leaves `<name>.migrating-<uuid>` behind. It
            // is not user data, and treating it as such made the next launch
            // write a `files: 0` marker and skip the real migration forever.
            if is_migration_temp(&entry.file_name().to_string_lossy()) {
                continue;
            }
            return true;
        }
        if kind.is_dir() && has_files(&entry.path()) {
            return true;
        }
    }
    false
}

fn is_migration_temp(name: &str) -> bool {
    name.contains(".migrating-")
}

fn remove_migrating_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            remove_migrating_temps(&path);
        } else if kind.is_file() && is_migration_temp(&entry.file_name().to_string_lossy()) {
            let _ = fs::remove_file(path);
        }
    }
}

fn dotfile_destination(name: &str, data_root: &Path, musics: &Path) -> PathBuf {
    match name {
        // The readers keep library and track metadata next to the media.
        ".turkify-library.json" | ".turkify-meta.json" => musics.join(name),
        // Devices belong to the data root.
        _ => data_root.join(name),
    }
}

fn has_data(dir: &Path) -> bool {
    has_files(&dir.join("Musics"))
        || dir.join(".turkify-library.json").is_file()
        || dir.join(".turkify-meta.json").is_file()
        || dir.join(".turkify-devices.json").is_file()
        || [
            "lan-token",
            "host-token",
            "lan-share.json",
            "app-handoff.json",
        ]
        .into_iter()
        .any(|name| dir.join(".runtime").join(name).is_file())
}

pub(crate) fn old_candidates(root: &Path, data_root: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let destination_musics = crate::media::musics_dir(root);
    let root_musics = root.join("Musics");
    if has_files(&root_musics) && root_musics != destination_musics {
        candidates.push(root.to_path_buf());
    }
    #[cfg(windows)]
    if let Some(profile) = env::var_os("USERPROFILE") {
        let profile = PathBuf::from(profile);
        for name in ["Desktop", "Downloads", "Documents"] {
            let candidate = profile.join(name).join("Turkify");
            if has_data(&candidate) && candidate != root && candidate != data_root {
                candidates.push(candidate);
            }
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = env::var_os("HOME") {
        let home = PathBuf::from(home);
        for candidate in crate::macos_paths::legacy_candidate_paths(&home, root, data_root)
            .into_iter()
            .skip(1)
        {
            if has_data(&candidate) && candidate != root && candidate != data_root {
                candidates.push(candidate);
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    if let Some(home) = env::var_os("HOME") {
        let home = PathBuf::from(home);
        for name in ["Desktop", "Downloads", "Documents"] {
            let candidate = home.join(name).join("Turkify");
            if has_data(&candidate) && candidate != root && candidate != data_root {
                candidates.push(candidate);
            }
        }
    }
    candidates
}

fn copy_verified(source: &Path, destination: &Path) -> io::Result<()> {
    if destination.exists() {
        return Ok(());
    }
    let bytes = fs::read(source)?;
    let parent = destination
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::Other, "Hedef üst klasör yok"))?;
    fs::create_dir_all(parent)?;
    let temporary = destination.with_file_name(format!(
        "{}.migrating-{}",
        destination
            .file_name()
            .unwrap_or_default()
            .to_string_lossy(),
        uuid::Uuid::new_v4()
    ));
    fs::write(&temporary, &bytes)?;
    let same = Sha256::digest(&bytes) == Sha256::digest(fs::read(&temporary)?);
    if !same {
        let _ = fs::remove_file(&temporary);
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Hash uyuşmuyor: {}", source.display()),
        ));
    }
    fs::rename(&temporary, destination)
}

fn copy_tree(source: &Path, destination: &Path, copied: &mut usize) -> io::Result<()> {
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target = destination.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target, copied)?;
        } else if entry.file_type()?.is_file() {
            if is_migration_temp(&entry.file_name().to_string_lossy()) {
                continue;
            }
            copy_verified(&entry.path(), &target)?;
            *copied += 1;
        }
    }
    Ok(())
}

fn write_marker(runtime: &Path, source: &str, files: usize) -> io::Result<()> {
    let marker = runtime.join("migration-v1.json");
    let value = serde_json::json!({
        "version": 1,
        "source": source,
        "files": files,
        "completedAt": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
    });
    fs::write(marker, serde_json::to_string(&value)?)
}

/// Copies old Turkify data once, never overwrites destination content and never
/// deletes the source. `TURKIFY_DATA_DIR` still redirects the whole destination.
pub fn migrate_old_data(root: &Path) -> io::Result<()> {
    let data_root = crate::playback_api::data_dir(root);
    let destination_musics = crate::media::musics_dir(root);
    let candidates = old_candidates(root, &data_root);
    migrate_old_data_from_candidates(&data_root, &destination_musics, candidates)
}

fn migrate_old_data_from_candidates(
    data_root: &Path,
    destination_musics: &Path,
    candidates: Vec<PathBuf>,
) -> io::Result<()> {
    let runtime = data_root.join(".runtime");
    fs::create_dir_all(&runtime)?;
    if runtime.join("migration-v1.json").is_file() {
        return Ok(());
    }
    let mut candidates = candidates
        .into_iter()
        .filter(|candidate| has_data(candidate) && candidate != data_root)
        .collect::<Vec<_>>();
    if candidates.is_empty() {
        return write_marker(&runtime, "", 0);
    }
    if candidates.len() > 1 {
        let names = candidates
            .iter()
            .map(|path| path.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        let pending = runtime.join("migration-pending.json");
        fs::write(&pending, serde_json::to_string(&names)?)?;
        return Err(io::Error::new(
            io::ErrorKind::Other,
            format!(
                "Birden fazla eski veri klasörü bulundu: {}. Otomatik seçim yapılmadı; bir klasörü seçip diğerini kaldırın veya taşımayı yeniden deneyin.",
                names.join(", ")
            ),
        ));
    }
    let source = candidates.remove(0);
    remove_migrating_temps(destination_musics);
    if has_files(destination_musics) {
        // A non-empty destination is never overwritten by an old source.
        return write_marker(&runtime, &source.to_string_lossy(), 0);
    }

    let mut copied = 0usize;
    for entry in fs::read_dir(&source)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".turkify-") {
            copy_verified(
                &entry.path(),
                &dotfile_destination(&name, data_root, destination_musics),
            )?;
            copied += 1;
        }
    }
    let source_runtime = source.join(".runtime");
    for name in [
        "lan-token",
        "host-token",
        "lan-share.json",
        "app-handoff.json",
    ] {
        let source_file = source_runtime.join(name);
        if source_file.is_file() {
            copy_verified(&source_file, &runtime.join(name))?;
            copied += 1;
        }
    }
    let source_musics = source.join("Musics");
    if source_musics.is_dir() {
        copy_tree(&source_musics, &destination_musics, &mut copied)?;
    }
    write_marker(&runtime, &source.to_string_lossy(), copied)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(name: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf) {
        let base = env::current_dir()
            .unwrap()
            .join("target")
            .join(format!("migration-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("install");
        let old = base.join("old");
        let profile = base.join("profile");
        let data = base.join("data");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&old).unwrap();
        fs::create_dir_all(&profile).unwrap();
        fs::create_dir_all(&data).unwrap();
        (root, old, profile, data)
    }

    fn with_profile<T>(profile: &Path, data: &Path, action: impl FnOnce() -> T) -> T {
        let old_profile = env::var_os("USERPROFILE");
        let old_home = env::var_os("HOME");
        let old_data = env::var_os("TURKIFY_DATA_DIR");
        #[cfg(windows)]
        env::set_var("USERPROFILE", profile);
        #[cfg(unix)]
        {
            env::set_var("HOME", profile);
            env::remove_var("USERPROFILE");
        }
        env::set_var("TURKIFY_DATA_DIR", data);
        let result = action();
        match old_profile {
            Some(value) => env::set_var("USERPROFILE", value),
            None => env::remove_var("USERPROFILE"),
        }
        match old_home {
            Some(value) => env::set_var("HOME", value),
            None => env::remove_var("HOME"),
        }
        match old_data {
            Some(value) => env::set_var("TURKIFY_DATA_DIR", value),
            None => env::remove_var("TURKIFY_DATA_DIR"),
        }
        result
    }

    fn cleanup(base: &Path) {
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn fresh_profile_has_no_migration_prompt() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (root, _old, profile, data) = setup("fresh");
        let base = root.parent().unwrap().to_path_buf();
        with_profile(&profile, &data, || migrate_old_data(&root)).unwrap();
        assert!(data.join(".runtime").join("migration-v1.json").is_file());
        assert!(!data
            .join(".runtime")
            .join("migration-pending.json")
            .exists());
        cleanup(&base);
    }

    #[test]
    fn old_media_and_settings_copied_once_with_hashes() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (root, old, profile, data) = setup("copy");
        let base = root.parent().unwrap().to_path_buf();
        let old_musics = old.join("Musics");
        fs::create_dir_all(&old_musics).unwrap();
        let source_song = old_musics.join("song.mp3");
        fs::write(&source_song, b"song-bytes").unwrap();
        fs::write(old.join(".turkify-library.json"), r#"{"likedIds":["a"]}"#).unwrap();
        fs::write(old.join(".turkify-meta.json"), r#"{"song.mp3":{}}"#).unwrap();
        fs::write(old.join(".turkify-devices.json"), r#"{"device":1}"#).unwrap();
        fs::create_dir_all(old.join(".runtime")).unwrap();
        fs::write(old.join(".runtime").join("lan-token"), "token").unwrap();

        with_profile(&profile, &data, || migrate_old_data(&old)).unwrap();
        let copied = data.join("Musics").join("song.mp3");
        assert_eq!(fs::read(&copied).unwrap(), b"song-bytes");
        assert_eq!(
            Sha256::digest(fs::read(&copied).unwrap()),
            Sha256::digest(fs::read(&source_song).unwrap())
        );
        assert_eq!(
            fs::read_to_string(data.join("Musics").join(".turkify-library.json")).unwrap(),
            r#"{"likedIds":["a"]}"#
        );
        assert_eq!(
            fs::read_to_string(data.join("Musics").join(".turkify-meta.json")).unwrap(),
            r#"{"song.mp3":{}}"#
        );
        assert_eq!(
            fs::read_to_string(data.join(".turkify-devices.json")).unwrap(),
            r#"{"device":1}"#
        );
        assert_eq!(
            fs::read_to_string(data.join(".runtime").join("lan-token")).unwrap(),
            "token"
        );
        assert_eq!(fs::read(&source_song).unwrap(), b"song-bytes");
        assert!(data.join(".runtime").join("migration-v1.json").is_file());

        fs::write(&source_song, b"changed").unwrap();
        with_profile(&profile, &data, || migrate_old_data(&old)).unwrap();
        assert_eq!(fs::read(&copied).unwrap(), b"song-bytes");
        assert_eq!(fs::read(&source_song).unwrap(), b"changed");
        cleanup(&base);
    }

    #[test]
    fn destination_content_is_never_overwritten() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (root, old, profile, data) = setup("no-overwrite");
        let base = root.parent().unwrap().to_path_buf();
        fs::create_dir_all(data.join("Musics")).unwrap();
        fs::write(data.join("Musics").join("existing.mp3"), b"existing").unwrap();
        fs::create_dir_all(old.join("Musics")).unwrap();
        fs::write(old.join("Musics").join("song.mp3"), b"new").unwrap();

        with_profile(&profile, &data, || migrate_old_data(&old)).unwrap();
        assert_eq!(
            fs::read(data.join("Musics").join("existing.mp3")).unwrap(),
            b"existing"
        );
        assert!(!data.join("Musics").join("song.mp3").exists());
        assert!(data.join(".runtime").join("migration-v1.json").is_file());
        cleanup(&base);
    }

    #[test]
    fn interrupted_migrating_temp_does_not_block_resume() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (root, old, profile, data) = setup("resume");
        let base = root.parent().unwrap().to_path_buf();
        fs::create_dir_all(old.join("Musics")).unwrap();
        fs::write(old.join("Musics").join("song.mp3"), b"song").unwrap();
        fs::create_dir_all(data.join("Musics")).unwrap();
        let temp = data.join("Musics").join("song.mp3.migrating-dead");
        fs::write(&temp, b"partial").unwrap();

        with_profile(&profile, &data, || migrate_old_data(&old)).unwrap();

        assert_eq!(
            fs::read(data.join("Musics").join("song.mp3")).unwrap(),
            b"song"
        );
        assert!(!temp.exists());
        let marker: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(data.join(".runtime").join("migration-v1.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(marker["files"], serde_json::json!(1));
        cleanup(&base);
    }

    #[test]
    fn multiple_sources_create_pending_instead_of_choosing() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (root, _old, profile, data) = setup("ambiguous");
        let base = root.parent().unwrap().to_path_buf();
        fs::create_dir_all(profile.join("Desktop").join("Turkify").join("Musics")).unwrap();
        fs::write(
            profile
                .join("Desktop")
                .join("Turkify")
                .join("Musics")
                .join("a.mp3"),
            b"a",
        )
        .unwrap();
        fs::create_dir_all(profile.join("Downloads").join("Turkify").join("Musics")).unwrap();
        fs::write(
            profile
                .join("Downloads")
                .join("Turkify")
                .join("Musics")
                .join("b.mp3"),
            b"b",
        )
        .unwrap();

        let result = with_profile(&profile, &data, || migrate_old_data(&root));
        assert!(result.is_err());
        assert!(data
            .join(".runtime")
            .join("migration-pending.json")
            .is_file());
        assert!(!data.join("Musics").join("a.mp3").exists());
        cleanup(&base);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_data_paths_use_xdg_then_home() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (root, _old, profile, data) = setup("xdg");
        let base = root.parent().unwrap().to_path_buf();
        let old_home = env::var_os("HOME");
        let old_xdg = env::var_os("XDG_DATA_HOME");
        let old_data = env::var_os("TURKIFY_DATA_DIR");
        env::set_var("HOME", &profile);
        env::set_var("XDG_DATA_HOME", &data);
        env::remove_var("TURKIFY_DATA_DIR");
        assert_eq!(crate::playback_api::data_dir(&root), data.join("Turkify"));
        assert_eq!(
            crate::media::musics_dir(&root),
            data.join("Turkify").join("Musics")
        );
        env::remove_var("XDG_DATA_HOME");
        let expected = profile.join(".local").join("share").join("Turkify");
        assert_eq!(crate::playback_api::data_dir(&root), expected);
        assert_eq!(crate::media::musics_dir(&root), expected.join("Musics"));
        match old_home {
            Some(value) => env::set_var("HOME", value),
            None => env::remove_var("HOME"),
        }
        match old_xdg {
            Some(value) => env::set_var("XDG_DATA_HOME", value),
            None => env::remove_var("XDG_DATA_HOME"),
        }
        match old_data {
            Some(value) => env::set_var("TURKIFY_DATA_DIR", value),
            None => env::remove_var("TURKIFY_DATA_DIR"),
        }
        cleanup(&base);
    }

    #[test]
    fn mac_legacy_folder_migrates_with_fake_home_on_linux() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (root, _old, profile, data) = setup("mac-legacy");
        let base = root.parent().unwrap().to_path_buf();
        let old = profile.join("Desktop").join("turkify mac");
        fs::create_dir_all(old.join("Musics")).unwrap();
        fs::create_dir_all(old.join(".runtime")).unwrap();
        fs::write(old.join("Musics").join("song.mp3"), b"song").unwrap();
        fs::write(old.join(".turkify-library.json"), b"{\"likedIds\":[]}").unwrap();
        fs::write(
            old.join(".runtime").join("lan-share.json"),
            b"{\"enabled\":true}",
        )
        .unwrap();
        let candidates = crate::macos_paths::legacy_candidate_paths(&profile, &root, &data);

        migrate_old_data_from_candidates(&data, &data.join("Musics"), candidates.clone()).unwrap();
        assert_eq!(
            fs::read(data.join("Musics").join("song.mp3")).unwrap(),
            b"song"
        );
        assert!(data.join("Musics").join(".turkify-library.json").is_file());
        assert!(data.join(".runtime").join("lan-share.json").is_file());
        assert!(old.join("Musics").join("song.mp3").is_file());
        assert!(data.join(".runtime").join("migration-v1.json").is_file());

        fs::write(old.join("Musics").join("song.mp3"), b"changed").unwrap();
        migrate_old_data_from_candidates(&data, &data.join("Musics"), candidates).unwrap();
        assert_eq!(
            fs::read(data.join("Musics").join("song.mp3")).unwrap(),
            b"song"
        );
        cleanup(&base);
    }

    #[test]
    fn override_redirects_all_mutable_paths() {
        let _guard = crate::TEST_ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let (root, _old, profile, data) = setup("override");
        let base = root.parent().unwrap().to_path_buf();
        with_profile(&profile, &data, || {
            assert_eq!(crate::playback_api::data_dir(&root), data);
            assert_eq!(crate::media::musics_dir(&root), data.join("Musics"));
        });
        cleanup(&base);
    }
}
