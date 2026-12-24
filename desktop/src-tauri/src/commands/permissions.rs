// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! A remembered choice lives in the native profile, never in the project.
//! Restore one desktop preference across conversations, folders and providers.
//! Every turn still needs a fresh grant.
use super::Folder;
use crate::{github_reads::Login, settings};
use ring::hmac;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Ask,
    Auto,
    Full,
}

#[derive(Default)]
pub(super) enum Permissions {
    #[default]
    Ask,
    Auto(Folder, Login, bool),
    Full,
}

// The mode belongs to the desktop profile. A keyless connection still
// uses Ask, without overwriting the user's preference.
#[derive(Default)]
pub(super) struct Recipient {
    pub provider: String,
    pub authenticated: bool,
}

impl Recipient {
    pub fn new(provider: &str, key: Option<&str>) -> Self {
        Self {
            provider: provider.to_owned(),
            authenticated: !provider.trim().is_empty() && key.is_some_and(|k| !k.trim().is_empty()),
        }
    }
}

// Never promote an older per-folder choice into desktop-wide access.
const RECORD: &str = "command-mode.json";
const KEY: &str = "command-mode.key";

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", deny_unknown_fields)]
enum Choice {
    Auto { login: Login, allow_edits: bool },
    Full,
}

impl Choice {
    fn permissions(self, home: Folder) -> Permissions {
        match self {
            Self::Auto { login, allow_edits } => Permissions::Auto(home, login, allow_edits),
            Self::Full => Permissions::Full,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Remembered {
    choice: Choice,
    tag: Vec<u8>,
}

pub(super) fn private_file(path: &Path) -> Option<fs::File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let info = file.metadata().ok()?;
    (info.is_file()
        && info.uid() == unsafe { libc::geteuid() }
        && info.mode() & 0o077 == 0
        && info.nlink() == 1)
        .then_some(file)
}

fn binding(profile: &Path, home: &Folder, choice: Choice) -> Result<Vec<u8>, String> {
    let profile = Folder::resolve(profile)?;
    serde_json::to_vec(&(
        "square-desktop-command-mode-v1",
        profile.key()?,
        home.key()?,
        choice,
    ))
    .map_err(|e| e.to_string())
}

fn clear(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Cannot clear saved command permissions: {e}")),
    }
}

pub(super) fn eligible(profile: &Path, root: &Folder) -> Result<(), String> {
    root.open()?;
    eligible_path(profile, &root.path)
}

pub(super) fn eligible_path(profile: &Path, path: &Path) -> Result<(), String> {
    let data = profile
        .canonicalize()
        .map_err(|_| "Cannot check the desktop profile.")?;
    if data.starts_with(path) || path.starts_with(&data) {
        return Err("Choose a workspace separate from the desktop app’s private profile.".into());
    }
    let hidden = |c: &std::path::Component| c.as_os_str().as_encoded_bytes().starts_with(b".");
    if let Some(name) = path.components().find(hidden) {
        return Err(format!(
            "“{}” is a hidden folder. Square cannot use it or a folder inside it. Choose a project elsewhere.",
            name.as_os_str().display()
        ));
    }
    if path.parent().is_none()
        || settings::home()
            .canonicalize()
            .map_or(true, |home| home.starts_with(path))
    {
        return Err(
            "Choose a project folder, not your home folder or a folder that contains it.".into(),
        );
    }
    Ok(())
}

fn home_folder() -> Result<Folder, String> {
    let home = Folder::resolve(&settings::home())?;
    if home.path.parent().is_none() {
        return Err("Cannot verify your home folder.".into());
    }
    home.open()?;
    Ok(home)
}

impl Permissions {
    pub fn has_record(profile: &Path) -> bool {
        [RECORD, KEY].iter().any(|name| {
            !profile
                .join(name)
                .symlink_metadata()
                .is_err_and(|e| e.kind() == ErrorKind::NotFound)
        })
    }

    pub fn edits(&self) -> bool {
        matches!(self, Self::Auto(_, _, true))
    }

    pub fn mode(&self) -> Mode {
        match self {
            Self::Ask => Mode::Ask,
            Self::Auto(..) => Mode::Auto,
            Self::Full => Mode::Full,
        }
    }

    pub fn restore(profile: &Path) -> Self {
        Self::read(profile).unwrap_or_default()
    }

    fn read(profile: &Path) -> Option<Self> {
        let saved: Remembered =
            serde_json::from_reader(private_file(&profile.join(RECORD))?).ok()?;
        let mut file = private_file(&profile.join(KEY))?;
        let mut secret = [0; 32];
        if file.metadata().ok()?.len() != secret.len() as u64 {
            return None;
        }
        file.read_exact(&mut secret).ok()?;
        let home = home_folder().ok()?;
        let data = binding(profile, &home, saved.choice).ok()?;
        let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
        hmac::verify(&key, &data, &saved.tag).ok()?;
        Some(saved.choice.permissions(home))
    }

    pub fn change(profile: &Path, mode: Mode, allow_edits: bool) -> Result<Self, String> {
        let path = profile.join(RECORD);
        let key_path = profile.join(KEY);
        // Revoke first, including on a failed downgrade. Never reuse a
        // signing key for a new selection, even for the same mode.
        let removed = clear(&path);
        let cleared = clear(&key_path);
        removed.and(cleared).map_err(|error| {
            format!("Ask is active for this session. Could not clear saved access. Retry before restarting. {error}")
        })?;
        if mode == Mode::Ask {
            return Ok(Self::Ask);
        }
        let home = home_folder()?;
        let choice = if mode == Mode::Full {
            Choice::Full
        } else {
            Choice::Auto {
                login: Login::current(&home.path),
                allow_edits,
            }
        };
        let data = binding(profile, &home, choice)?;
        let mut secret = [0; 32];
        getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
        let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
        let tag = hmac::sign(&key, &data).as_ref().to_vec();
        let bytes = serde_json::to_vec(&Remembered { choice, tag }).map_err(|e| e.to_string())?;
        settings::write_private(&key_path, &secret)
            .and_then(|_| settings::write_private(&path, &bytes))
            .map_err(|e| format!("Cannot remember desktop command permissions: {e}"))?;
        Ok(choice.permissions(home))
    }
}

/// Only the native session can construct a read scope. No paths from a
/// command or a saved receipt are accepted as new roots.
pub(crate) struct ReadAccess<'a> {
    workspace: &'a Folder,
    home: &'a Folder,
    pub excluded: Vec<(u64, u64)>,
}

impl<'a> ReadAccess<'a> {
    pub(super) fn new(
        workspace: &'a Folder,
        home: &'a Folder,
        profile: &Path,
    ) -> Result<Self, String> {
        let private = profile
            .metadata()
            .map_err(|_| "Cannot check private desktop storage.")?;
        let mut excluded = vec![(private.dev(), private.ino())];
        // On macOS, application data lives under a visible directory. Check
        // directory identities as well as names, including on case-folding disks.
        if cfg!(target_os = "macos") {
            match home.path.join("Library").symlink_metadata() {
                Ok(info) => excluded.push((info.dev(), info.ino())),
                Err(e) if e.kind() == ErrorKind::NotFound => (),
                Err(_) => return Err("Cannot check private application storage.".into()),
            }
        }
        Ok(Self {
            workspace,
            home,
            excluded,
        })
    }

    pub fn workspace(&self) -> &Path {
        &self.workspace.path
    }

    pub fn roots(&self) -> [&Path; 2] {
        [&self.workspace.path, &self.home.path]
    }

    pub fn open(&self, base: &Path) -> Result<fs::File, String> {
        [self.workspace, self.home]
            .into_iter()
            .find(|f| f.path == base)
            .ok_or("This folder is outside your grants.")?
            .open()
    }
}
