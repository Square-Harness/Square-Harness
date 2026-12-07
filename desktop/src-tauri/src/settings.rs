//! Launcher settings and the private app-data layout.
//!
//! `<app-data>/settings.json` keeps the workspace, the optional CA file and metadata about the
//! scoped token (its model and expiry, never the token itself). The token lives in
//! `<app-data>/deepinfra/credential`, written by the minting helper with mode 0600.
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// The model the bundled harness pins (read from `mathagent/deepinfra.py` by build.rs).
pub const BUNDLED_MODEL: &str = env!("SH_BUNDLED_MODEL");
const RENEW_NOTICE_SECONDS: u64 = 7 * 24 * 3600;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct TokenInfo {
    pub model: String,
    /// Unix seconds, from the token's `exp` claim.
    pub expires_at: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Settings {
    pub workspace: Option<PathBuf>,
    pub ca_file: Option<PathBuf>,
    pub token: Option<TokenInfo>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    /// No credential file: the harness can still open saved work.
    None,
    Ok,
    /// Valid, but expires within a week.
    Expiring,
    Expired,
    /// Minted for another model than the one this version pins.
    ModelChanged,
}

#[derive(Clone)]
pub struct Paths {
    pub data: PathBuf,
    pub python: PathBuf,
    pub helper: PathBuf,
}

impl Paths {
    pub fn settings(&self) -> PathBuf {
        self.data.join("settings.json")
    }
    pub fn credential_dir(&self) -> PathBuf {
        self.data.join("deepinfra")
    }
    pub fn credential(&self) -> PathBuf {
        self.credential_dir().join("credential")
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
    pub fn certifi(&self) -> PathBuf {
        self.python
            .join("lib/python3.12/site-packages/certifi/cacert.pem")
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
    let temporary = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name().unwrap().to_string_lossy(),
        std::process::id()
    ));
    {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    fs::rename(&temporary, path)
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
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

    pub fn access(&self, paths: &Paths) -> Access {
        if !paths.credential().is_file() {
            return Access::None;
        }
        let Some(token) = &self.token else {
            return Access::Ok;
        };
        if token.model != BUNDLED_MODEL {
            return Access::ModelChanged;
        }
        let now = now();
        if token.expires_at <= now {
            Access::Expired
        } else if token.expires_at - now <= RENEW_NOTICE_SECONDS {
            Access::Expiring
        } else {
            Access::Ok
        }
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
