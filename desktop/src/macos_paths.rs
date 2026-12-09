use std::path::{Path, PathBuf};

pub(crate) fn data_dir(home: &Path, override_dir: Option<&Path>) -> PathBuf {
    if let Some(path) = override_dir.filter(|path| path.is_absolute()) {
        return path.to_path_buf();
    }
    home.join("Library")
        .join("Application Support")
        .join("Turkify")
}

pub(crate) fn musics_dir(home: &Path, override_dir: Option<&Path>) -> PathBuf {
    if let Some(path) = override_dir.filter(|path| path.is_absolute()) {
        return path.join("Musics");
    }
    home.join("Music").join("Turkify")
}

pub(crate) fn webkit_profile_dirs(home: &Path, identifier: &str) -> Vec<PathBuf> {
    ["WebKit", "Caches", "HTTPStorages"]
        .into_iter()
        .map(|folder| home.join("Library").join(folder).join(identifier))
        .collect()
}

pub(crate) fn legacy_candidate_paths(
    home: &Path,
    application_root: &Path,
    data_root: &Path,
) -> Vec<PathBuf> {
    let mut paths = vec![application_root.to_path_buf()];
    for folder in ["Desktop", "Downloads", "Documents"] {
        for name in ["turkify mac", "Turkify"] {
            paths.push(home.join(folder).join(name));
        }
    }
    paths.retain(|path| path != data_root);
    paths.dedup();
    paths
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    #[test]
    fn mac_paths_use_application_support_and_music() {
        let home = Path::new("/fake/home");
        assert_eq!(
            super::data_dir(home, None),
            PathBuf::from("/fake/home/Library/Application Support/Turkify")
        );
        assert_eq!(
            super::musics_dir(home, None),
            PathBuf::from("/fake/home/Music/Turkify")
        );
    }

    #[test]
    #[cfg(unix)]
    fn absolute_data_override_redirects_music_and_state() {
        let home = Path::new("/fake/home");
        let override_dir = Path::new("/fake/data");
        assert_eq!(super::data_dir(home, Some(override_dir)), override_dir);
        assert_eq!(
            super::musics_dir(home, Some(override_dir)),
            PathBuf::from("/fake/data/Musics")
        );
        assert_eq!(
            super::data_dir(home, Some(Path::new("relative"))),
            PathBuf::from("/fake/home/Library/Application Support/Turkify")
        );
    }

    #[test]
    fn webkit_cleanup_covers_all_bundle_profile_locations() {
        let paths =
            super::webkit_profile_dirs(Path::new("/fake/home"), "com.cany38.turkify.desktop");
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/fake/home/Library/WebKit/com.cany38.turkify.desktop"),
                PathBuf::from("/fake/home/Library/Caches/com.cany38.turkify.desktop"),
                PathBuf::from("/fake/home/Library/HTTPStorages/com.cany38.turkify.desktop"),
            ]
        );
    }

    #[test]
    fn legacy_candidates_include_old_mac_folder_names() {
        let paths = super::legacy_candidate_paths(
            Path::new("/fake/home"),
            Path::new("/fake/home/Desktop/turkify mac"),
            Path::new("/fake/data"),
        );
        assert!(paths.contains(&PathBuf::from("/fake/home/Desktop/turkify mac")));
        assert!(paths.contains(&PathBuf::from("/fake/home/Downloads/turkify mac")));
        assert!(paths.contains(&PathBuf::from("/fake/home/Documents/turkify mac")));
        assert!(paths.contains(&PathBuf::from("/fake/home/Desktop/Turkify")));
    }
}
