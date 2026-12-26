// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! A proposal is never a grant. Only a native user turn under a trusted root can
//! reach this module. Parse all steps before starting any operation.
use crate::{everyday, github_reads, host_process};
use std::ffi::CString;
use std::fs::{File, OpenOptions, Permissions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

pub enum Plan {
    Inspect(everyday::Plan),
    Github(github_reads::Plan),
    Clone {
        url: String,
        name: String,
        cwd: PathBuf,
    },
}

impl Plan {
    pub fn scope_note(&self) -> &'static str {
        match self {
            Self::Inspect(op) => op.scope_note(),
            Self::Github(_) => {
                "Read-only query through your GitHub.com account. Results may include private data."
            }
            Self::Clone { .. } => "Public HTTPS clone into a new folder without your credentials.",
        }
    }

    pub fn run(
        self,
        folder: File,
        cancel: &AtomicBool,
        output: impl Fn(&str, &[u8]) + Sync,
    ) -> Result<i32, String> {
        match self {
            Self::Github(op) => op.run(cancel, output),
            Self::Inspect(op) => {
                op.validate_folder(&folder)?;
                op.run(cancel, output)
            }
            Self::Clone { url, name, cwd } => {
                clone_public(&url, &name, &cwd, folder, cancel, output)
            }
        }
    }
}

/// A clone can only contact an exact public forge URL pasted by the person
/// sending this message. Links in model output, tools, files and previous
/// turns are never candidates. Retain the URLs, not the rest of the prompt.
pub fn clone_sources(message: &str) -> Vec<String> {
    message
        .split_whitespace()
        .map(|s| s.trim_matches(|c: char| "<>\"'\x60(),".contains(c)))
        .filter(|s| public_repo(s).is_some())
        .map(str::to_owned)
        .collect()
}

fn visible_name(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with(['.', '-'])
        && !s.ends_with('.')
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

fn public_repo(source: &str) -> Option<&str> {
    let path = source.strip_prefix("https://")?;
    let mut parts = path.strip_suffix('/').unwrap_or(path).split('/');
    // Bounded destinations avoid arbitrary local services, custom ports,
    // tokens, URL aliases and user-selected transport helpers.
    match parts.next()? {
        "github.com" | "gitlab.com" | "codeberg.org" | "bitbucket.org" => (),
        _ => return None,
    }
    if !visible_name(parts.next()?) {
        return None;
    }
    let repo = parts.next()?;
    let name = repo.strip_suffix(".git").unwrap_or(repo);
    (visible_name(name) && parts.next().is_none()).then_some(name)
}

pub fn plan(
    command: &str,
    access: &crate::commands::ReadAccess<'_>,
    cwd: &Path,
    helper: &Path,
    python: &Path,
    path_env: &str,
    sources: &[String],
    login: github_reads::Login,
) -> Result<Plan, String> {
    crate::restricted::location(cwd, access)?;
    let steps = everyday::sequence(command);
    if let Some(queries) = steps
        .as_ref()
        .filter(|v| v.iter().any(|args| args.first().is_some_and(|s| s == "gh")))
    {
        // Never mix an authenticated query with a filesystem operation.
        return github_reads::plan(queries, login).map(Plan::Github);
    }
    let clone = match steps.as_deref() {
        Some([words]) if matches!(words.as_slice(), [name, op, ..] if name=="git" && op=="clone") => {
            Some(&words[2..])
        }
        _ => None,
    };
    if let Some(args) = clone {
        if !cwd.starts_with(access.workspace()) {
            return Err("Automatic clones need a destination in the workspace.".into());
        }
        let (source, name) = match args {
            [url] => (url, None),
            [url, arg] => (url, Some(arg.as_str())),
            _ => return Err("These Git options need your approval.".into()),
        };
        let default = public_repo(source).filter(|_| sources.contains(source))
            .ok_or("Automatic cloning needs a public HTTPS repository link from this message. Other sources may use your credentials.")?;
        let name = name.unwrap_or(default);
        if !visible_name(name)
            || !matches!(cwd.join(name).try_exists(), Ok(false))
            || cwd.join(name).symlink_metadata().is_ok()
        {
            return Err(
                "The destination must be a new folder directly inside the working directory."
                    .into(),
            );
        }
        if cwd.as_os_str().as_encoded_bytes().contains(&b':') {
            return Err("Git cannot isolate the configuration of this folder.".into());
        }
        if !Path::new("/usr/bin/git").is_file() {
            return Err("The system Git executable is unavailable for a restricted clone.".into());
        }
        return Ok(Plan::Clone {
            url: source.clone(),
            name: name.into(),
            cwd: cwd.into(),
        });
    }
    everyday::plan(command, access, cwd, helper, python, path_env).map(Plan::Inspect)
}

fn clone_public(
    url: &str,
    name: &str,
    cwd: &Path,
    folder: File,
    cancel: &AtomicBool,
    output: impl Fn(&str, &[u8]) + Sync,
) -> Result<i32, String> {
    // Use a private staging directory on the same volume. Never let Git open
    // the final destination. Publish only a completed, still-authorized clone.
    let verify_parent = || -> Result<(), String> {
        let pinned = folder.metadata().map_err(|e| e.to_string())?;
        let active = cwd.metadata().map_err(|e| e.to_string())?;
        if (pinned.dev(), pinned.ino()) != (active.dev(), active.ino())
            || cwd.canonicalize().ok().as_deref() != Some(cwd)
        {
            return Err("The checkout folder changed.".into());
        }
        Ok(())
    };
    verify_parent()?;
    let temp = tempfile::Builder::new()
        .permissions(Permissions::from_mode(0o700))
        .prefix(".square-clone-")
        .tempdir_in(cwd)
        .map_err(|e| format!("Cannot prepare a private clone: {e}"))?;
    let stage = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(temp.path())
        .map_err(|e| e.to_string())?;
    verify_parent()?;
    let mut git = Command::new("/usr/bin/git");
    git.env_clear()
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("HOME", temp.path())
        .env("XDG_CONFIG_HOME", temp.path())
        .env("TMPDIR", temp.path())
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CEILING_DIRECTORIES", cwd)
        .env("GIT_ALLOW_PROTOCOL", "https")
        .args([
            "-c",
            "credential.helper=",
            "-c",
            "http.followRedirects=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.https.allow=always",
            "clone",
            "--template=",
            "--no-recurse-submodules",
            "--",
            url,
            "checkout",
        ]);
    let fd = stage.as_raw_fd();
    unsafe {
        git.pre_exec(move || {
            if libc::fchdir(fd) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let code = host_process::run_process(git, cancel, &output)?;
    if code != 0 {
        return Ok(code);
    }
    if cancel.load(Ordering::Acquire) {
        return Err("Clone cancelled.".into());
    }
    verify_parent()?;
    let dest = CString::new(name).map_err(|e| e.to_string())?;
    // Link-relative, exclusive rename. A concurrent file creation wins even
    // if the directory was empty during planning.
    #[cfg(target_os = "macos")]
    let result = unsafe {
        libc::renameatx_np(
            stage.as_raw_fd(),
            c"checkout".as_ptr(),
            folder.as_raw_fd(),
            dest.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            stage.as_raw_fd(),
            c"checkout".as_ptr(),
            folder.as_raw_fd(),
            dest.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result != 0 {
        return Err(format!(
            "Could not install this checkout in a new folder: {}",
            std::io::Error::last_os_error()
        ));
    }
    output("stdout", format!("Cloned into {name}.\n").as_bytes());
    Ok(0)
}
