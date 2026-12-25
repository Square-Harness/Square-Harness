// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Launcher settings and the private app-data layout.
//!
//! `<app-data>/settings.json` keeps the workspace, the optional CA file and non-secret provider
//! account metadata (never the API key itself). The user chooses the OS keychain, this session
//! only, or an unencrypted `<app-data>/<provider>/credential` (mode 0600 in a mode 0700 directory).
//! Older DeepInfra settings files still load their workspace and CA
//! file, while ignoring legacy DeepInfra tokens.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

// Tauri already scopes the app-data directory by identifier. Use that same
// identifier outside app data, too. Never fall back to the release keychain.
static APPLICATION_ID: OnceLock<String> = OnceLock::new();

pub fn set_application_id(id: &str) {
    APPLICATION_ID
        .set(id.to_owned())
        .expect("one desktop application per process");
}

pub fn application_id() -> &'static str {
    APPLICATION_ID
        .get()
        .expect("desktop application identifier")
}

/// The same identifier selects the authenticated endpoint, account and private file.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    OpenRouter,
    Mistral,
    Compatible,
}

impl Provider {
    pub fn id(self) -> &'static str {
        match self {
            Self::OpenRouter => "openrouter",
            Self::Mistral => "mistral",
            Self::Compatible => "compatible",
        }
    }
}

impl AsRef<str> for Provider {
    fn as_ref(&self) -> &str {
        self.id()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageKind {
    Keychain,
    File,
    /// Only returned to the launcher UI. These accounts live outside Settings.
    Session,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct AccountInfo {
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub limit: Option<f64>,
    #[serde(default)]
    pub limit_remaining: Option<f64>,
    #[serde(default)]
    pub limit_reset: Option<String>,
    #[serde(default)]
    pub usage: Option<f64>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub is_free_tier: bool,
    #[serde(default)]
    pub credits_remaining: Option<f64>,
    #[serde(default)]
    pub warnings: Vec<String>,
    #[serde(default)]
    pub storage: Option<StorageKind>,
    /// Mistral capabilities are interpreted in Python. Native settings retain the
    /// exact entries so a new session can reopen the same catalog without a key.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

impl AccountInfo {
    fn ids(&self) -> impl Iterator<Item = &str> {
        self.models.iter().filter_map(|entry| entry["id"].as_str())
    }

    pub fn select_model(&mut self, model: &str) -> Result<(), String> {
        if !self.ids().any(|id| id == model) {
            return Err("Choose an available Mistral model or refresh the list.".into());
        }
        self.model = Some(model.to_owned());
        Ok(())
    }

    pub fn update_catalog(&mut self, previous: Option<&AccountInfo>) -> Result<(), String> {
        let ids: HashSet<_> = self.ids().collect();
        if ids.is_empty()
            || ids.len() != self.models.len()
            || ids
                .iter()
                .any(|id| id.is_empty() || id.chars().any(char::is_control))
        {
            return Err("Mistral did not return a usable model list.".into());
        }
        // The account's ordering is not consent to use a model. Only carry over
        // a choice confirmed by the user that is still in this account's list.
        let selected = previous
            .and_then(|info| info.model.as_deref())
            .filter(|id| ids.contains(*id));
        self.model = selected.map(str::to_owned);
        Ok(())
    }

    pub fn selected_model(&self) -> Option<&str> {
        self.model
            .as_deref()
            .filter(|selected| self.ids().any(|id| id == *selected))
    }

    pub fn selection(&self) -> Option<(String, Vec<Value>)> {
        Some((self.selected_model()?.to_owned(), self.models.clone()))
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Settings {
    pub workspace: Option<PathBuf>,
    #[serde(default)]
    pub openrouter: Option<AccountInfo>,
    #[serde(default)]
    pub mistral: Option<AccountInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub compatible: Vec<crate::compatible::Entry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_compatible: Option<String>,
    #[serde(default)]
    pub provider: Provider,
    // Older versions wrote "managed" by default. That value alone is not consent.
    #[serde(default)]
    tex: crate::tex::Choice,
    #[serde(default)]
    tex_downloads: bool,
    /// Settings of a newer version, kept for when the user returns to it.
    #[serde(flatten)]
    newer: serde_json::Map<String, Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    /// No active provider key: the harness can still open saved work offline.
    None,
    /// A provider key is available to pass to the harness.
    Connected,
}

#[derive(Clone)]
pub struct Paths {
    pub data: PathBuf,
    pub python: PathBuf,
}

impl Paths {
    pub fn settings(&self) -> PathBuf {
        self.data.join("settings.json")
    }
    pub fn account_dir(&self, provider: impl AsRef<str>) -> PathBuf {
        self.data.join(provider.as_ref())
    }
    pub fn credential(&self, provider: impl AsRef<str>) -> PathBuf {
        self.account_dir(provider).join("credential")
    }
    pub fn runtime_dir(&self) -> PathBuf {
        self.data.join("runtime")
    }
    pub fn logs(&self) -> PathBuf {
        self.data.join("logs")
    }
    pub fn log_file(&self) -> PathBuf {
        self.logs().join("harness.log")
    }
    pub fn pid_file(&self) -> PathBuf {
        self.data.join("harness.pid")
    }
    /// The Python Lab sandbox helper, installed next to the bundled Python.
    pub fn sandbox_helper(&self) -> PathBuf {
        self.python
            .parent()
            .map(|resources| resources.join("sandbox").join("sqh-sandbox"))
            .unwrap_or_default()
    }
    /// Scratch folders of Python Lab runs and the sandbox's Matplotlib cache.
    pub fn sandbox_root(&self) -> PathBuf {
        self.data.join("sandbox")
    }
    pub fn certifi(&self) -> PathBuf {
        self.python
            .join("lib/python3.12/site-packages/certifi/cacert.pem")
    }
    pub fn launch_contract(&self) -> PathBuf {
        self.python
            .join("lib/python3.12/site-packages/mathagent/desktop_launch.json")
    }
    pub fn interpreter(&self) -> PathBuf {
        self.python.join("bin/python3.12")
    }
}

/// Create a directory (and parents) and restrict it to its owner.
pub fn private_dir(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

/// Keep the profile exclusive even if two launchers use separate D-Bus sessions.
pub fn lock_profile(data: &Path) -> std::io::Result<fs::File> {
    let lock = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(data.join("launcher.lock"))?;
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::WouldBlock {
            return Err(std::io::Error::new(
                error.kind(),
                "Square Harness already uses this desktop profile.",
            ));
        }
        return Err(error);
    }
    Ok(lock)
}

/// Write a file atomically with mode 0600 (temporary file in the same folder, then rename).
pub fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().expect("file path has a parent");
    let mut nonce = [0u8; 8];
    let _ = getrandom::fill(&mut nonce);
    let suffix = nonce.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let temporary = parent.join(format!(
        ".{}.tmp-{}-{suffix}",
        path.file_name().unwrap().to_string_lossy(),
        std::process::id()
    ));
    let write_result = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&temporary, path)
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    write_result
}

impl Settings {
    pub fn tex_choice(&self) -> crate::tex::Choice {
        if self.tex_downloads {
            self.tex
        } else {
            crate::tex::Choice::System
        }
    }

    pub fn legacy_tex(&self) -> bool {
        self.tex == crate::tex::Choice::Managed && !self.tex_downloads
    }

    pub fn set_tex_choice(&mut self, choice: crate::tex::Choice) {
        self.tex = choice;
        self.tex_downloads = choice == crate::tex::Choice::Managed;
    }

    pub fn account(&self, provider: Provider) -> Option<&AccountInfo> {
        match provider {
            Provider::OpenRouter => self.openrouter.as_ref(),
            Provider::Mistral => self.mistral.as_ref(),
            Provider::Compatible => None,
        }
    }

    pub fn set_account(&mut self, provider: Provider, info: Option<AccountInfo>) {
        match provider {
            Provider::OpenRouter => self.openrouter = info,
            Provider::Mistral => self.mistral = info,
            Provider::Compatible => {
                unreachable!("compatible endpoints use per-profile credentials")
            }
        }
    }

    pub fn load(paths: &Paths) -> Settings {
        let bytes = fs::read(paths.settings()).unwrap_or_default();
        if let Ok(settings) = serde_json::from_slice(&bytes) {
            return settings;
        }
        // After a rollback, one value can be unknown to this version. Keep the others, above
        // all the workspace, and leave the original where the next save cannot reach it.
        let mut known = serde_json::Map::new();
        if let Ok(Value::Object(saved)) = serde_json::from_slice(&bytes) {
            let _ = write_private(&paths.data.join("settings.unreadable.json"), &bytes);
            for (name, value) in saved {
                known.insert(name.clone(), value);
                if serde_json::from_value::<Settings>(Value::Object(known.clone())).is_err() {
                    known.remove(&name);
                }
            }
        }
        serde_json::from_value(Value::Object(known)).unwrap_or_default()
    }

    pub fn save(&self, paths: &Paths) -> std::io::Result<()> {
        private_dir(&paths.data)?;
        write_private(
            &paths.settings(),
            &serde_json::to_vec_pretty(self).expect("settings serialise"),
        )
    }

    pub fn default_workspace() -> PathBuf {
        match application_id() {
            "org.squareharness.desktop" => home().join("Square Harness"),
            "org.squareharness.desktop.preview" => home().join("Square Harness Preview"),
            id => home().join(format!("Square Harness ({id})")),
        }
    }

    pub fn workspace_or_default(&self) -> PathBuf {
        self.workspace
            .clone()
            .unwrap_or_else(Settings::default_workspace)
    }
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// macOS folders that are privacy-protected (permission tied to the code signature, asked again
/// after each ad-hoc-signed update) or synced by iCloud. Returns a short reason, or None.
pub fn folder_warning(path: &Path) -> Option<&'static str> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let home = home();
    let protected = [
        (
            "Documents",
            "macOS asks for permission to use Documents, and asks again after each app update.",
        ),
        (
            "Desktop",
            "macOS asks for permission to use the Desktop, and asks again after each app update.",
        ),
        (
            "Downloads",
            "macOS asks for permission to use Downloads, and asks again after each app update.",
        ),
        (
            "Library/Mobile Documents",
            "iCloud Drive may move files off this Mac or sync the private .mathagent folder.",
        ),
    ];
    protected
        .iter()
        .find(|(folder, _)| path.starts_with(home.join(folder)))
        .map(|(_, reason)| *reason)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn loads_legacy_deepinfra_settings_preserving_workspace() {
        let dir = TempDir::new().unwrap();
        let paths = Paths {
            data: dir.path().to_path_buf(),
            python: dir.path().join("python"),
        };
        let legacy = serde_json::json!({
            "workspace": "/tmp/my-research",
            "ca_file": "/tmp/corp-ca.pem",
            "token": {
                "model": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
                "expires_at": 1999999999u64
            }
        });
        fs::write(paths.settings(), serde_json::to_vec(&legacy).unwrap()).unwrap();
        let loaded = Settings::load(&paths);
        assert_eq!(loaded.workspace, Some(PathBuf::from("/tmp/my-research")));
        assert!(loaded.openrouter.is_none());
    }
}
