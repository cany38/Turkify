use std::fs;
use std::path::{Path, PathBuf};

use lofty::config::WriteOptions;
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::prelude::*;
use lofty::tag::Tag;

pub struct Tags<'a> {
    pub title: &'a str,
    pub artist: &'a str,
    pub album: &'a str,
    pub cover: Option<&'a [u8]>,
}

pub fn write(path: &Path, tags: Tags<'_>) -> Result<(), String> {
    let staged = staging_path(path);
    fs::copy(path, &staged).map_err(|error| error.to_string())?;
    let outcome = tag_copy(&staged, &tags)
        .and_then(|()| fs::rename(&staged, path).map_err(|error| error.to_string()));
    if outcome.is_err() {
        let _ = fs::remove_file(&staged);
    }
    outcome
}

fn tag_copy(path: &Path, tags: &Tags<'_>) -> Result<(), String> {
    let mut tagged = lofty::read_from_path(path).map_err(|error| error.to_string())?;
    let kind = tagged.primary_tag_type();
    if tagged.primary_tag_mut().is_none() {
        tagged.insert_tag(Tag::new(kind));
    }
    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "etiket alani yok".to_string())?;
    if !tags.title.is_empty() {
        tag.set_title(tags.title.to_string());
    }
    if !tags.artist.is_empty() {
        tag.set_artist(tags.artist.to_string());
    }
    if !tags.album.is_empty() {
        tag.set_album(tags.album.to_string());
    }
    if let Some(data) = tags.cover {
        let mime = if data.starts_with(&[0x89, b'P', b'N', b'G']) {
            MimeType::Png
        } else {
            MimeType::Jpeg
        };
        tag.push_picture(Picture::new_unchecked(
            PictureType::CoverFront,
            Some(mime),
            None,
            data.to_vec(),
        ));
    }
    tagged
        .save_to_path(path, WriteOptions::default())
        .map_err(|error| error.to_string())
}

fn staging_path(path: &Path) -> PathBuf {
    let stem = path
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    let extension = path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    path.with_file_name(format!("{stem}.tagging{extension}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_lofty_cannot_read_is_left_untouched() {
        let dir = std::env::temp_dir().join(format!("turkify-tags-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("broken.m4a");
        fs::write(&path, b"not an audio file").unwrap();
        let outcome = write(
            &path,
            Tags {
                title: "Title",
                artist: "Artist",
                album: "",
                cover: None,
            },
        );
        assert!(outcome.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"not an audio file");
        assert!(!dir.join("broken.tagging.m4a").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
