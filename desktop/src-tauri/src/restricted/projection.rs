// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Project regular, visible inputs by descriptor. No workspace path is handed to the
//! sandbox. In particular --read would grant access to the whole tree beneath it.
use super::{ReadAccess, REVIEW};
use std::ffi::{CStr, CString, OsStr};
use std::fs::{self, File, FileTimes};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Scope {
    File,
    Listing,
    Names,
    Tree,
    History,
    Status,
    Diff,
}

pub(super) struct Input {
    path: PathBuf,
    file: File,
    scope: Scope,
    project: bool,
    excluded: Vec<(u64, u64)>,
    // What a comparison is about, when it names files or folders. Empty: everything visible.
    only: Vec<PathBuf>,
}

fn visible(name: &OsStr, project: bool) -> bool {
    let Some(s) = name.to_str() else { return false };
    let n = s.to_ascii_lowercase();
    // Hidden project inputs are useful. A home-wide search must not walk
    // account state, and the app's own private data is never project input.
    (project || !n.starts_with('.'))
        && !matches!(
            n.as_str(),
            ".git" | ".mathagent" | ".ssh" | ".gnupg" | ".aws" | ".kube" | ".docker"
        )
        && !n.chars().any(char::is_control)
        && !matches!(
            n.strip_prefix('.').and_then(|s| s.split('.').next()),
            Some("env" | "token" | "git-credentials" | "npmrc" | "pypirc")
        )
        && !matches!(
            n.trim_start_matches('.').split('.').next(),
            Some(
                "id_rsa"
                    | "id_ed25519"
                    | "id_ecdsa"
                    | "id_dsa"
                    | "credential"
                    | "credentials"
                    | "secrets"
                    | "secret"
                    | "passwords"
                    | "tokens"
                    | "netrc"
            )
        )
        && !matches!(
            n.trim_start_matches('.'),
            "auth.json" | "project.md" | "project-deleted.md"
        )
        && !matches!(
            n.rsplit('.').next(),
            Some(
                "pem" | "key" | "p12" | "pfx" | "jks" | "kdbx" | "env" | "keychain" | "keychain-db"
            )
        )
}

pub(super) fn relative(path: &Path, project: bool) -> Result<(), String> {
    if path.components().all(|c| match c {
        Component::CurDir => true,
        Component::Normal(name) => visible(name, project),
        _ => false,
    }) {
        Ok(())
    } else {
        Err("This path is outside automatic workspace access.".into())
    }
}

// Every call is for one component from Path::components or readdir. Check the
// opened descriptor too, so a change between lookup and open cannot widen access.
fn regular(parent: &File, name: &CStr, excluded: &[(u64, u64)]) -> io::Result<Option<libc::stat>> {
    let fd = parent.as_raw_fd();
    let mut info = std::mem::MaybeUninit::uninit();
    if unsafe {
        libc::fstatat(
            fd,
            name.as_ptr(),
            info.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    let kind = info.st_mode & libc::S_IFMT;
    if !(kind == libc::S_IFDIR || kind == libc::S_IFREG && info.st_nlink == 1)
        || info.st_dev as u64 != parent.metadata()?.dev()
        || excluded.contains(&(info.st_dev as u64, info.st_ino as u64))
    {
        return Ok(None);
    }
    Ok(Some(info))
}

fn child(parent: &File, name: &OsStr, excluded: &[(u64, u64)]) -> io::Result<Option<File>> {
    let name = CString::new(name.as_bytes())?;
    let Some(info) = regular(parent, &name, excluded)? else {
        return Ok(None);
    };
    let fd = parent.as_raw_fd();
    let flags =
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOCTTY;
    let raw = unsafe { libc::openat(fd, name.as_ptr(), flags) };
    if raw < 0 {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_fd(raw) };
    let meta = file.metadata()?;
    if (meta.dev(), meta.ino()) != (info.st_dev as u64, info.st_ino as u64)
        || !(meta.is_dir() || meta.is_file() && meta.nlink() == 1)
    {
        return Err(io::Error::other("Workspace input changed."));
    }
    Ok(Some(file))
}

/// Presentation only. Never invoke Git, read config, or follow a gitdir
/// pointer outside the selected folder to label a worktree.
pub(crate) fn head_branch(root: &File) -> Option<String> {
    let git = child(root, OsStr::new(".git"), &[]).ok()??;
    if !git.metadata().ok()?.is_dir() {
        return None;
    }
    let head = child(&git, OsStr::new("HEAD"), &[]).ok()??;
    if !head.metadata().ok()?.is_file() {
        return None;
    }
    // Ignore damaged or oversized metadata instead of displaying a prefix.
    let mut line = String::new();
    head.take(libc::PATH_MAX as u64)
        .read_to_string(&mut line)
        .ok()?;
    let branch = line.strip_suffix('\n')?.strip_prefix("ref: refs/heads/")?;
    (!branch.is_empty() && !branch.chars().any(char::is_whitespace)).then(|| branch.to_owned())
}

fn walk(parent: &File, path: &Path, excluded: &[(u64, u64)]) -> io::Result<File> {
    let mut dir = parent.try_clone()?;
    for component in path.components() {
        match component {
            Component::CurDir => (),
            Component::Normal(name) => {
                dir = child(&dir, name, excluded)?
                    .ok_or_else(|| io::Error::other("Unsupported input."))?;
            }
            _ => return Err(io::Error::other("Unsupported path.")),
        }
    }
    Ok(dir)
}

/// Check evidence uses the same descriptor walk as a projected project.
/// Only an absent component counts as a missing file. Inaccessible paths,
/// symlinks, special files and hard links cannot establish absence.
pub(crate) fn check_input(root: &File, path: &Path) -> io::Result<Option<File>> {
    relative(path, true).map_err(io::Error::other)?;
    match walk(root, path, &[]) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Ok(file) if file.metadata()?.is_file() => Ok(Some(file)),
        Ok(_) => Err(io::Error::other("Expected a file.")),
        Err(e) => Err(e),
    }
}

pub(super) fn directory(root: &Path, rel: &Path, access: &ReadAccess<'_>) -> Result<File, String> {
    let pinned = access.open(root)?;
    subdirectory(&pinned, rel, &access.excluded).map_err(|_| REVIEW.to_owned())
}

pub(super) fn subdirectory(root: &File, rel: &Path, excluded: &[(u64, u64)]) -> io::Result<File> {
    relative(rel, true).map_err(io::Error::other)?;
    let dir = walk(root, rel, excluded)?;
    if !dir.metadata()?.is_dir() {
        return Err(io::Error::other("Invalid workspace folder."));
    }
    Ok(dir)
}

pub(super) fn select(
    dir: &File,
    path: PathBuf,
    scope: Scope,
    project: bool,
    excluded: &[(u64, u64)],
    only: &[PathBuf],
) -> Result<Input, String> {
    relative(&path, project)?;
    if path.as_os_str().is_empty() {
        return Err(REVIEW.into());
    }
    let file = walk(dir, &path, excluded).map_err(|_| REVIEW)?;
    if scope == Scope::File && !file.metadata().map_err(|_| REVIEW)?.is_file() {
        return Err(REVIEW.into());
    }
    if matches!(scope, Scope::Status | Scope::Diff | Scope::History) {
        let git = walk(dir, Path::new(".git"), excluded).map_err(|_| REVIEW)?;
        if !git.metadata().map_err(|_| REVIEW)?.is_dir() {
            return Err(REVIEW.into());
        }
    }
    Ok(Input {
        path,
        file,
        scope,
        project,
        excluded: excluded.to_vec(),
        only: only.to_vec(),
    })
}

// read_dir takes a path, so enumerate the already opened directory instead.
// fdopendir takes ownership on success. A clone shares its cursor with the source.
struct Entries(*mut libc::DIR);

impl Drop for Entries {
    fn drop(&mut self) {
        unsafe {
            libc::closedir(self.0);
        }
    }
}

fn entries(dir: &File, mut visit: impl FnMut(&OsStr) -> io::Result<()>) -> io::Result<()> {
    let fd = dir.try_clone()?.into_raw_fd();
    let handle = unsafe { libc::fdopendir(fd) };
    if handle.is_null() {
        let e = io::Error::last_os_error();
        unsafe {
            libc::close(fd);
        }
        return Err(e);
    }
    let entries = Entries(handle);
    unsafe {
        libc::rewinddir(entries.0);
    }
    loop {
        #[cfg(target_os = "macos")]
        let errno = unsafe { libc::__error() };
        #[cfg(target_os = "linux")]
        let errno = unsafe { libc::__errno_location() };
        unsafe {
            *errno = 0;
        }
        let entry = unsafe { libc::readdir(entries.0) };
        if entry.is_null() {
            return if unsafe { *errno } == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            };
        }
        let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes();
        if name != b"." && name != b".." {
            visit(OsStr::from_bytes(name))?;
        }
    }
}

fn check(cancel: &AtomicBool) -> io::Result<()> {
    if cancel.load(Ordering::Acquire) {
        return Err(io::ErrorKind::Interrupted.into());
    }
    Ok(())
}

fn copy(mut file: File, target: &Path, listing: bool, cancel: &AtomicBool) -> io::Result<()> {
    let meta = file.metadata()?;
    if target.exists() {
        return Ok(());
    }
    if !listing {
        // Snapshot large trees without duplicating their data on APFS. The new
        // inode belongs only to the command. No hard link ever reaches the job.
        #[cfg(target_os = "macos")]
        {
            let path = CString::new(target.as_os_str().as_bytes())?;
            if unsafe { libc::fclonefileat(file.as_raw_fd(), libc::AT_FDCWD, path.as_ptr(), 0) }
                == 0
            {
                return Ok(());
            }
        }
    }
    let mut out = File::create_new(target)?;
    if listing {
        out.set_len(meta.len())?;
    } else {
        let mut left = meta.len();
        #[cfg(target_os = "linux")]
        if unsafe { libc::ioctl(out.as_raw_fd(), libc::FICLONE, file.as_raw_fd()) } == 0 {
            left = 0;
        }
        let mut buf = vec![0u8; 64 * 1024];
        while left > 0 {
            check(cancel)?;
            let n = left.min(buf.len() as u64) as usize;
            file.read_exact(&mut buf[..n])?;
            out.write_all(&buf[..n])?;
            left -= n as u64;
        }
    }
    out.set_permissions(fs::Permissions::from_mode(meta.mode() & 0o777))?;
    out.set_times(FileTimes::new().set_modified(meta.modified()?))
}

fn listing_file(target: &Path, meta: &libc::stat) -> io::Result<()> {
    use std::time::{Duration, UNIX_EPOCH};

    let out = File::create_new(target)?;
    out.set_len(meta.st_size as u64)?;
    out.set_permissions(fs::Permissions::from_mode(meta.st_mode as u32 & 0o777))?;
    let seconds = Duration::from_secs(meta.st_mtime.unsigned_abs());
    let modified = if meta.st_mtime < 0 {
        UNIX_EPOCH.checked_sub(seconds)
    } else {
        UNIX_EPOCH.checked_add(seconds)
    }
    .and_then(|t| t.checked_add(Duration::from_nanos(meta.st_mtime_nsec as u64)))
    .ok_or_else(|| io::Error::other("File timestamp out of range."))?;
    out.set_times(FileTimes::new().set_modified(modified))
}

fn git_entry(path: &Path, name: &OsStr) -> bool {
    let Some(n) = name.to_str() else {
        return false;
    };
    if path == Path::new(".git") {
        return matches!(
            n,
            "objects" | "refs" | "packed-refs" | "shallow" | "index" | "HEAD"
        );
    }
    if path == Path::new(".git/objects") {
        return n == "pack" || n.len() == 2 && n.bytes().all(|c| c.is_ascii_hexdigit());
    }
    visible(name, false)
}

fn generated(name: &OsStr) -> bool {
    matches!(
        name.to_str(),
        Some("node_modules" | "venv" | "__pycache__" | "target")
    )
}

impl Input {
    /// Walk names from the pinned input. Do not copy the files or even open
    /// regular files (large personal folders may include cloud placeholders).
    pub(super) fn names(
        &self,
        depth: usize,
        cancel: &AtomicBool,
        mut visit: impl FnMut(&Path, bool, usize) -> io::Result<()>,
    ) -> io::Result<()> {
        check(cancel)?;
        let dir = self.file.metadata()?.is_dir();
        visit(Path::new(""), dir, 0)?;
        if !dir || depth == 0 {
            return Ok(());
        }
        let mut dirs = vec![(PathBuf::new(), 0)];
        while let Some((path, level)) = dirs.pop() {
            let src = walk(&self.file, &path, &self.excluded)?;
            entries(&src, |name| {
                check(cancel)?;
                if !visible(name, self.project) {
                    return Ok(());
                }
                let Some(meta) = regular(&src, &CString::new(name.as_bytes())?, &self.excluded)?
                else {
                    return Ok(());
                };
                let directory = meta.st_mode & libc::S_IFMT == libc::S_IFDIR;
                if directory && generated(name) {
                    return Ok(());
                }
                let entry = path.join(name);
                visit(&entry, directory, level + 1)?;
                if directory && level + 1 < depth {
                    dirs.push((entry, level + 1));
                }
                Ok(())
            })?;
        }
        Ok(())
    }

    fn asked(&self, path: &Path) -> bool {
        self.only.is_empty() || self.only.iter().any(|named| path.starts_with(named))
    }

    pub(super) fn compares_files(&self) -> bool {
        matches!(self.scope, Scope::Status | Scope::Diff)
    }

    pub(super) fn add_deleted(&self, names: &[u8], args: &mut Vec<String>) -> Result<(), String> {
        for bytes in names.split(|&b| b == 0).filter(|s| !s.is_empty()) {
            let path = Path::new(OsStr::from_bytes(bytes));
            if self.asked(path)
                && relative(path, self.project).is_ok()
                && walk(&self.file, path, &self.excluded)
                    .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
            {
                args.push(format!(":(literal){}", path.display()));
            }
        }
        // An empty pathspec means "the entire repository", including its
        // withheld files. Never send that fallback to a comparison.
        if args.last().is_some_and(|s| s == "--") {
            return Err("No visible project files to compare.".into());
        }
        Ok(())
    }

    pub(super) fn project(
        &self,
        work: &Path,
        cancel: &AtomicBool,
        args: &mut Vec<String>,
    ) -> io::Result<()> {
        check(cancel)?;
        let target = work.join(&self.path);
        if self.file.metadata()?.is_file() {
            fs::create_dir_all(target.parent().unwrap())?;
            return copy(
                self.file.try_clone()?,
                &target,
                matches!(self.scope, Scope::Listing | Scope::Names),
                cancel,
            );
        }
        let git = matches!(self.scope, Scope::History | Scope::Status | Scope::Diff);
        let compare = self.compares_files();
        if compare {
            args.push("--".into());
        }
        let mut dirs = vec![PathBuf::new()];
        while let Some(path) = dirs.pop() {
            let src = walk(&self.file, &path, &self.excluded)?;
            let dest = target.join(&path);
            fs::create_dir_all(&dest)?;
            let in_git = path.starts_with(".git");
            entries(&src, |name| {
                check(cancel)?;
                let ignore = self.scope == Scope::Status && name == ".gitignore";
                let metadata =
                    in_git || ignore || git && path.as_os_str().is_empty() && name == ".git";
                if in_git && !git_entry(&path, name)
                    || !metadata && (self.scope == Scope::History || !visible(name, self.project))
                {
                    return Ok(());
                }
                // A shallow listing needs only metadata. Opening every child
                // can trigger unrelated OS prompts or hydrate cloud files.
                if matches!(self.scope, Scope::Names | Scope::Listing) {
                    let Some(meta) =
                        regular(&src, &CString::new(name.as_bytes())?, &self.excluded)?
                    else {
                        return Ok(());
                    };
                    let target = dest.join(name);
                    if meta.st_mode & libc::S_IFMT == libc::S_IFDIR {
                        if self.scope == Scope::Listing {
                            fs::create_dir_all(target)?;
                        } else if !generated(name) {
                            dirs.push(path.join(name));
                        }
                    } else if !target.exists() {
                        if self.scope == Scope::Listing {
                            listing_file(&target, &meta)?;
                        } else {
                            File::create_new(target)?;
                        }
                    }
                    return Ok(());
                }
                let Some(item) = child(&src, name, &self.excluded)? else {
                    return Ok(());
                };
                let dir = item.metadata()?.is_dir();
                if dir && ignore {
                    return Ok(());
                }
                if dir {
                    if metadata || !generated(name) {
                        dirs.push(path.join(name));
                    }
                } else {
                    let file = path.join(name);
                    if compare && !metadata && self.asked(&file) {
                        args.push(format!(":(literal){}", file.display()));
                    }
                    copy(item, &dest.join(name), false, cancel)?;
                }
                Ok(())
            })?;
        }
        Ok(())
    }
}
