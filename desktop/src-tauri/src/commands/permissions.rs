// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! A remembered choice lives in the native profile, never in the project.
//! Its format cannot represent Full access or arbitrary filesystem grants.
use super::Folder;
use crate::{github_reads::Login, settings};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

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
    Auto(Folder, Login),
    Full,
}

/// Bind consent to the actual recipient. The credential never enters an
/// approval record, chat, diagnostic or WebView.
#[derive(Default)]
pub(super) struct Recipient {
    pub provider: String,
    credential: Option<[u8; 32]>,
}

impl Recipient {
    pub fn new(provider: &str, key: Option<&str>) -> Self {
        Self {
            provider: provider.to_owned(),
            credential: key.map(|value| Sha256::digest(value.as_bytes()).into()),
        }
    }

    fn binding(&self, root: &Folder) -> Option<String> {
        let mut digest = Sha256::new();
        digest.update(self.credential?);
        digest.update(self.provider.as_bytes());
        digest.update([0]);
        digest.update(root.path.as_os_str().as_encoded_bytes());
        Some(format!("{:x}", digest.finalize()))
    }
}

// Hidden project files were outside the previous consent. Never expand
// an existing grant silently.
const AUTO_VERSION: u8 = 4;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Remembered {
    recipient: String,
    login: Login,
    workspace: Folder,
    home: Folder,
}

fn location(profile: &Path, root: &Folder, version: u8) -> PathBuf {
    let digest = Sha256::digest(root.path.as_os_str().as_encoded_bytes());
    profile.join(format!("auto-v{version}-{digest:x}.json"))
}

fn clear(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Cannot clear saved Auto access: {e}")),
    }
}

fn eligible(profile: &Path, root: &Folder) -> Result<(), String> {
    root.open()?;
    let path = &root.path;
    let data = profile
        .canonicalize()
        .map_err(|_| "Cannot check the desktop profile.")?;
    if data.starts_with(path) || path.starts_with(&data) {
        return Err("Choose a workspace separate from the desktop app’s private profile.".into());
    }
    if path.parent().is_none()
        || path
            .components()
            .any(|c| c.as_os_str().as_encoded_bytes().starts_with(b"."))
        || settings::home()
            .canonicalize()
            .map_or(true, |home| home.starts_with(path))
    {
        return Err(
            "Choose a visible project folder other than your home or its ancestors.".into(),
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
    pub fn mode(&self) -> Mode {
        match self {
            Self::Ask => Mode::Ask,
            Self::Auto(..) => Mode::Auto,
            Self::Full => Mode::Full,
        }
    }

    pub fn restore(profile: &Path, root: &Folder, recipient: &Recipient) -> Self {
        Self::read(profile, root, recipient).unwrap_or_default()
    }

    fn read(profile: &Path, root: &Folder, recipient: &Recipient) -> Option<Self> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(location(profile, root, AUTO_VERSION))
            .ok()?;
        let info = file.metadata().ok()?;
        if !info.is_file() || info.uid() != unsafe { libc::geteuid() } || info.mode() & 0o077 != 0 {
            return None;
        }
        let stored: Remembered = serde_json::from_reader(file).ok()?;
        if stored.workspace != *root || stored.recipient != recipient.binding(root)? {
            return None;
        }
        eligible(profile, root).ok()?;
        let home = home_folder().ok()?;
        (stored.home == home).then_some(Self::Auto(home, stored.login))
    }

    pub fn change(
        profile: &Path,
        root: &Folder,
        mode: Mode,
        recipient: &Recipient,
    ) -> Result<Self, String> {
        if mode != Mode::Ask {
            if recipient.credential.is_none() {
                return Err("Connect a model provider before enabling automatic access.".into());
            }
            eligible(profile, root)?;
        }
        let path = location(profile, root, AUTO_VERSION);
        // Revoke the active receipt first. An invalid legacy entry must
        // never cause Auto to come back on the next launch.
        if mode != Mode::Auto {
            clear(&path)?;
        }
        for version in 1..AUTO_VERSION {
            clear(&location(profile, root, version))?;
        }
        match mode {
            Mode::Auto => {
                let home = home_folder()?;
                let saved = Remembered {
                    recipient: recipient
                        .binding(root)
                        .ok_or("Connect a model provider first.")?,
                    login: Login::current(&home.path),
                    workspace: root.clone(),
                    home: home.clone(),
                };
                let bytes = serde_json::to_vec(&saved).map_err(|e| e.to_string())?;
                settings::write_private(&path, &bytes)
                    .map_err(|e| format!("Cannot remember Auto for this workspace: {e}"))?;
                Ok(Self::Auto(home, saved.login))
            }
            Mode::Ask | Mode::Full => Ok(if mode == Mode::Full {
                Self::Full
            } else {
                Self::Ask
            }),
        }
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
