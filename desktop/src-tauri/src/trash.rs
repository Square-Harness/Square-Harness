// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! One file or folder of a linked folder, moved to the trash of the system. Nothing is ever deleted here: when the
//! system cannot keep the item, it stays where it is and the user reads why.
use serde::Deserialize;
use std::ffi::CString;
use std::fs::File;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// What the Python runtime saw at the path of the signed request (Journal.contents), and the unsaved texts of the
/// window that belong to it.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Facts {
    identity: (u64, u64),
    modified: i64,
    size: u64,
    kind: String,
    files: u64,
    hidden: u64,
    pub drafts: Vec<String>,
}

impl Facts {
    /// One file, seen by the caller itself.
    pub fn file(identity: (u64, u64), modified: i64, size: u64) -> Self {
        Self { identity, modified, size, kind: "file".into(), files: 0, hidden: 0, drafts: Vec::new() }
    }
}

fn count(n: u64, one: &str, many: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

/// The question: the real path, what a folder holds, and what is lost for good.
pub fn question(root: &Path, path: &str, facts: &Facts) -> (String, String) {
    let folder = facts.kind == "tree";
    let name = path.rsplit('/').next().unwrap_or(path);
    let mut text = root.join(path).display().to_string();
    if folder {
        text += &match (facts.files, facts.hidden) {
            (0, 0) => "\n\nThis folder has no files.".to_owned(),
            (files, 0) => format!("\n\nThis folder holds {}.", count(files, "file", "files")),
            (files, hidden) => format!(
                "\n\nThis folder holds {}, and {} that Square does not show.",
                count(files, "file", "files"),
                count(hidden, "item", "items")
            ),
        };
    }
    if !facts.drafts.is_empty() {
        text += "\n\nYour unsaved changes are lost for good in:\n";
        text += &facts.drafts.join("\n");
    }
    let kind = if folder { "the folder " } else { "" };
    (format!("Move {kind}“{name}” to the Trash?"), text)
}

fn name(part: &str) -> Result<CString, String> {
    if matches!(part, "" | "." | "..") {
        return Err("Invalid path.".into());
    }
    CString::new(part).map_err(|_| "Invalid path.".into())
}

/// The folder that holds the item, reached from the linked folder without following any link.
pub fn parent(root: &File, path: &str) -> Result<(File, CString), String> {
    let gone = || "The folder changed. Try again.".to_owned();
    let mut folder = root.try_clone().map_err(|_| gone())?;
    let mut parts = path.split('/').peekable();
    while let Some(part) = parts.next() {
        let part = name(part)?;
        if parts.peek().is_none() {
            return Ok((folder, part));
        }
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let fd = unsafe { libc::openat(folder.as_raw_fd(), part.as_ptr(), flags) };
        if fd < 0 {
            return Err(gone());
        }
        folder = unsafe { File::from_raw_fd(fd) };
    }
    Err(gone())
}

/// Device, inode, date and size of the item itself, a link not followed.
fn seen(folder: &File, leaf: &CString) -> Option<((u64, u64), i64, u64)> {
    let mut info = std::mem::MaybeUninit::<libc::stat>::uninit();
    let flags = libc::AT_SYMLINK_NOFOLLOW;
    if unsafe { libc::fstatat(folder.as_raw_fd(), leaf.as_ptr(), info.as_mut_ptr(), flags) } != 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    #[allow(clippy::unnecessary_cast)]
    Some((
        (info.st_dev as u64, info.st_ino as u64),
        (info.st_mtime as i64)
            .saturating_mul(1_000_000_000)
            .saturating_add(info.st_mtime_nsec as i64),
        info.st_size as u64,
    ))
}

/// The real path of an item, reached from the linked folder without following any link.
pub fn inside(root: &Path, folder: &File, path: &str) -> Result<PathBuf, String> {
    let (parent, leaf) = parent(folder, path)?;
    seen(&parent, &leaf).ok_or("This is no longer in the folder.")?;
    Ok(root.join(path))
}

/// The very folder at `path` when it is a repository of its own: it holds something named `.git`, whatever that is
/// (`_checkout` in square_files.py). Reached from the linked folder without following any link.
pub fn repository(folder: &File, path: &str) -> Result<(u64, u64), String> {
    let (inside, git) = parent(folder, &format!("{path}/.git"))?;
    seen(&inside, &git).ok_or("This folder is not a repository of its own.")?;
    let info = inside
        .metadata()
        .map_err(|_| "The folder changed. Try again.")?;
    Ok((info.dev(), info.ino()))
}

/// Move the item the user was asked about, and no other. `act` is the call to the system (`system`, below); it gives the
/// new place when it knows it. What the disk says afterwards is the outcome, whatever `act` answered.
pub fn carry(
    root: &Path,
    folder: &File,
    path: &str,
    facts: &Facts,
    act: impl FnOnce(&Path) -> Result<Option<PathBuf>, String>,
) -> Result<(), String> {
    // The lock of the saves and of the Assistant's edits in this folder (Journal._locked). Released with `folder`.
    if unsafe { libc::flock(folder.as_raw_fd(), libc::LOCK_EX) } != 0 {
        return Err("The linked folder is busy. Nothing was moved.".into());
    }
    let (inside, leaf) = parent(folder, path)?;
    if seen(&inside, &leaf) != Some((facts.identity, facts.modified, facts.size)) {
        return Err("It changed since you were asked. Nothing was moved.".into());
    }
    let answer = act(&root.join(path));
    let left = seen(&inside, &leaf).is_none_or(|(identity, ..)| identity != facts.identity);
    match (left, answer) {
        (true, Ok(Some(place))) => match place.symlink_metadata() {
            Ok(info) if (info.dev(), info.ino()) != facts.identity => Err(format!(
                "Something else took its place meanwhile and went to the Trash: {}.",
                place.display()
            )),
            _ => Ok(()),
        },
        (true, _) => Ok(()),
        (false, Err(reason)) => Err(format!(
            "It was not moved to the Trash, and is still in its folder. {reason}"
        )),
        (false, Ok(Some(place))) => Err(format!(
            "It is still in its folder. Something else took its place meanwhile and went to the Trash: {}.",
            place.display()
        )),
        (false, Ok(None)) => Err("It was not moved to the Trash, and is still in its folder.".into()),
    }
}

#[cfg(target_os = "macos")]
pub fn system(path: &Path) -> Result<Option<PathBuf>, String> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let text = path.to_str().ok_or("This path cannot be shown.")?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(text));
    let mut place = None;
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, Some(&mut place))
        .map_err(|error| error.localizedDescription().to_string())?;
    Ok(place
        .and_then(|url| url.path())
        .map(|path| PathBuf::from(path.to_string())))
}

#[cfg(target_os = "linux")]
pub fn system(path: &Path) -> Result<Option<PathBuf>, String> {
    use gtk::gio::{prelude::FileExt, Cancellable, File};
    File::for_path(path)
        .trash(None::<&Cancellable>)
        .map(|_| None)
        .map_err(|error| error.to_string())
}
