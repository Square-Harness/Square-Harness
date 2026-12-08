//! Launcher settings and the private app-data layout.
//!
//! `<app-data>/settings.json` keeps the workspace, the optional CA file and non-secret OpenRouter
//! account metadata (never the API key itself). The key lives in the OS keychain (Linux Secret
//! Service / macOS Keychain) or, when unavailable, in `<app-data>/openrouter/credential` (mode 0600
//! in a mode 0700 directory). Older DeepInfra settings files still load their workspace and CA
//! file, while ignoring legacy DeepInfra tokens.
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageKind {
    Keychain,
    File,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct OpenRouterInfo {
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
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Settings {
    pub workspace: Option<PathBuf>,
    pub ca_file: Option<PathBuf>,
    #[serde(default)]
    pub openrouter: Option<OpenRouterInfo>,
    /// The app's own TinyTeX (default) or the LaTeX already installed on the computer.
    #[serde(default)]
    pub tex: crate::tex::Choice,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    /// No OpenRouter key saved: the harness can still open saved work offline.
    None,
    /// An OpenRouter key is saved and ready to pass to the harness.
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
    pub fn openrouter_dir(&self) -> PathBuf {
        self.data.join("openrouter")
    }
    pub fn openrouter_credential(&self) -> PathBuf {
        self.openrouter_dir().join("credential")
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
    pub fn load(paths: &Paths) -> Settings {
        fs::read(paths.settings())
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, paths: &Paths) -> std::io::Result<()> {
        private_dir(&paths.data)?;
        write_private(
            &paths.settings(),
            &serde_json::to_vec_pretty(self).expect("settings serialise"),
        )
    }

    pub fn default_workspace() -> PathBuf {
        home().join("Square Harness")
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
    fn loads_legacy_deepinfra_settings_preserving_workspace_and_ca() {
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
        assert_eq!(loaded.ca_file, Some(PathBuf::from("/tmp/corp-ca.pem")));
        assert!(loaded.openrouter.is_none());
    }
}
