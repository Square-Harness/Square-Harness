//! OpenRouter credential storage (OS keychain with private-file fallback) and private runtime
//! key-file lifecycle for the bundled harness child.
use crate::settings::{private_dir, write_private, Paths, StorageKind};
use std::fs;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const SERVICE: &str = "org.squareharness.desktop";
const ACCOUNT: &str = "openrouter";
const LABEL: &str = "Square Harness OpenRouter API Key";

static RUNTIME_SEQ: AtomicU64 = AtomicU64::new(0);

/// A private runtime key file passed to the harness child via `OPENROUTER_API_KEY_FILE`.
/// Dropping it removes the file immediately.
pub struct RuntimeKeyFile {
    path: PathBuf,
}

impl RuntimeKeyFile {
    pub fn create(paths: &Paths, key: &str) -> std::io::Result<Self> {
        let dir = paths.runtime_dir();
        private_dir(&dir)?;
        let seq = RUNTIME_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!("openrouter-{}-{seq}.key", std::process::id()));
        write_private(&path, format!("{}\n", key.trim()).as_bytes())?;
        Ok(Self { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for RuntimeKeyFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Remove owned stale runtime key files left behind by crashed launcher processes.
pub fn cleanup_stale_runtime_files(paths: &Paths) {
    let dir = paths.runtime_dir();
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let my_uid = unsafe { libc::geteuid() };
    let my_pid = std::process::id() as i32;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(rest) = name.strip_prefix("openrouter-") else {
            continue;
        };
        let Some(pid_str) = rest.split('-').next() else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<i32>() else {
            continue;
        };
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.uid() != my_uid {
            continue;
        }
        // Only remove files owned by dead processes (or stale files from our own PID).
        let alive = pid > 1 && pid != my_pid && unsafe { libc::kill(pid, 0) } == 0;
        if !alive {
            let _ = fs::remove_file(&path);
        }
    }
}

fn read_file_key(path: &Path) -> Option<String> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    let my_uid = unsafe { libc::geteuid() };
    if !meta.file_type().is_file()
        || meta.uid() != my_uid
        || (meta.permissions().mode() & 0o077) != 0
    {
        return None;
    }
    let mut raw = String::new();
    file.take(16_385).read_to_string(&mut raw).ok()?;
    let trimmed = raw.trim().to_string();
    (!trimmed.is_empty() && trimmed.len() <= 16_384).then_some(trimmed)
}

fn write_file_key(paths: &Paths, key: &str) -> Result<(), String> {
    private_dir(&paths.openrouter_dir())
        .map_err(|e| format!("Cannot create private OpenRouter folder: {e}"))?;
    write_private(
        &paths.openrouter_credential(),
        format!("{}\n", key.trim()).as_bytes(),
    )
    .map_err(|e| format!("Cannot save OpenRouter key file: {e}"))
}

fn delete_file_key(paths: &Paths) {
    let _ = fs::remove_file(paths.openrouter_credential());
}

/// Store the OpenRouter API key in the OS keychain, falling back to a private 0600 file if
/// keychain storage is unavailable. Returns which backend stored the key.
pub fn store_key(paths: &Paths, key: &str) -> Result<StorageKind, String> {
    store_key_with(paths, key, true)
}

fn store_key_with(paths: &Paths, key: &str, try_keychain: bool) -> Result<StorageKind, String> {
    let key = key.trim();
    if key.is_empty() {
        return Err("Cannot store an empty OpenRouter key.".into());
    }
    if try_keychain && keychain_store(key).is_ok() {
        delete_file_key(paths);
        return Ok(StorageKind::Keychain);
    }
    write_file_key(paths, key)?;
    Ok(StorageKind::File)
}

/// Load the OpenRouter API key from the OS keychain or fallback private file.
/// Never reads legacy DeepInfra credentials.
pub fn load_key(paths: &Paths) -> Option<(String, StorageKind)> {
    load_key_with(paths, true)
}

fn load_key_with(paths: &Paths, try_keychain: bool) -> Option<(String, StorageKind)> {
    if try_keychain {
        if let Ok(Some(key)) = keychain_load() {
            return Some((key, StorageKind::Keychain));
        }
    }
    read_file_key(&paths.openrouter_credential()).map(|key| (key, StorageKind::File))
}

/// Remove the OpenRouter API key from both keychain and fallback file storage.
pub fn delete_key(paths: &Paths) {
    let _ = keychain_delete();
    delete_file_key(paths);
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{ACCOUNT, LABEL, SERVICE};
    use std::collections::HashMap;
    use zbus::blocking::Connection;
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

    const BUS_NAME: &str = "org.freedesktop.secrets";
    const SERVICE_PATH: &str = "/org/freedesktop/secrets";
    const DEFAULT_COLLECTION: &str = "/org/freedesktop/secrets/aliases/default";

    fn attrs() -> HashMap<&'static str, &'static str> {
        HashMap::from([("application", SERVICE), ("account", ACCOUNT)])
    }

    fn open_plain_session(conn: &Connection) -> Result<OwnedObjectPath, String> {
        let proxy = zbus::blocking::Proxy::new(
            conn,
            BUS_NAME,
            SERVICE_PATH,
            "org.freedesktop.Secret.Service",
        )
        .map_err(|e| e.to_string())?;
        let (_, session): (OwnedValue, OwnedObjectPath) = proxy
            .call("OpenSession", &("plain", Value::from("")))
            .map_err(|e| e.to_string())?;
        Ok(session)
    }

    fn close_session(conn: &Connection, session: &OwnedObjectPath) {
        if let Ok(proxy) = zbus::blocking::Proxy::new(
            conn,
            BUS_NAME,
            session.as_str(),
            "org.freedesktop.Secret.Session",
        ) {
            let _: Result<(), _> = proxy.call("Close", &());
        }
    }

    pub fn store(key: &str) -> Result<(), String> {
        let conn = Connection::session().map_err(|e| e.to_string())?;
        let session = open_plain_session(&conn)?;
        let result = (|| {
            let col = zbus::blocking::Proxy::new(
                &conn,
                BUS_NAME,
                DEFAULT_COLLECTION,
                "org.freedesktop.Secret.Collection",
            )
            .map_err(|e| e.to_string())?;
            let locked: bool = col.get_property("Locked").map_err(|e| e.to_string())?;
            if locked {
                return Err("Secret Service collection is locked".into());
            }
            let mut props: HashMap<&str, Value> = HashMap::new();
            props.insert("org.freedesktop.Secret.Item.Label", Value::from(LABEL));
            props.insert(
                "org.freedesktop.Secret.Item.Attributes",
                Value::from(attrs()),
            );
            let secret: (&OwnedObjectPath, Vec<u8>, Vec<u8>, &str) = (
                &session,
                Vec::new(),
                key.as_bytes().to_vec(),
                "text/plain; charset=utf8",
            );
            let (item, prompt): (OwnedObjectPath, OwnedObjectPath) = col
                .call("CreateItem", &(props, secret, true))
                .map_err(|e| e.to_string())?;
            if item.as_str() == "/" || prompt.as_str() != "/" {
                return Err("Secret Service requires interactive unlock".into());
            }
            Ok(())
        })();
        close_session(&conn, &session);
        result
    }

    pub fn load() -> Result<Option<String>, String> {
        let conn = Connection::session().map_err(|e| e.to_string())?;
        let session = open_plain_session(&conn)?;
        let result = (|| {
            let svc = zbus::blocking::Proxy::new(
                &conn,
                BUS_NAME,
                SERVICE_PATH,
                "org.freedesktop.Secret.Service",
            )
            .map_err(|e| e.to_string())?;
            let (unlocked, _locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) = svc
                .call("SearchItems", &(attrs(),))
                .map_err(|e| e.to_string())?;
            let Some(first) = unlocked.first() else {
                return Ok(None);
            };
            let secrets: HashMap<OwnedObjectPath, (OwnedObjectPath, Vec<u8>, Vec<u8>, String)> =
                svc.call("GetSecrets", &(vec![first.clone()], &session))
                    .map_err(|e| e.to_string())?;
            let Some((_, _, value, _)) = secrets.get(first) else {
                return Ok(None);
            };
            let text = String::from_utf8(value.clone()).map_err(|e| e.to_string())?;
            let trimmed = text.trim().to_string();
            Ok((!trimmed.is_empty()).then_some(trimmed))
        })();
        close_session(&conn, &session);
        result
    }

    pub fn delete() -> Result<(), String> {
        let conn = Connection::session().map_err(|e| e.to_string())?;
        let svc = zbus::blocking::Proxy::new(
            &conn,
            BUS_NAME,
            SERVICE_PATH,
            "org.freedesktop.Secret.Service",
        )
        .map_err(|e| e.to_string())?;
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) = svc
            .call("SearchItems", &(attrs(),))
            .map_err(|e| e.to_string())?;
        for path in unlocked.into_iter().chain(locked.into_iter()) {
            if let Ok(item) = zbus::blocking::Proxy::new(
                &conn,
                BUS_NAME,
                path.as_str(),
                "org.freedesktop.Secret.Item",
            ) {
                let _: Result<OwnedObjectPath, _> = item.call("Delete", &());
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{ACCOUNT, SERVICE};
    use std::io::Write;
    use std::process::{Command, Stdio};

    pub fn store(key: &str) -> Result<(), String> {
        // Use `security -i` on stdin so the key never appears in process argv.
        let mut child = Command::new("/usr/bin/security")
            .arg("-i")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let escaped = key.replace('\\', "\\\\").replace('"', "\\\"");
        let cmd =
            format!("add-generic-password -U -s \"{SERVICE}\" -a \"{ACCOUNT}\" -w \"{escaped}\"\n");
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(cmd.as_bytes()).map_err(|e| e.to_string())?;
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        if out.status.success() {
            Ok(())
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }

    pub fn load() -> Result<Option<String>, String> {
        let out = Command::new("/usr/bin/security")
            .args(["find-generic-password", "-s", SERVICE, "-a", ACCOUNT, "-w"])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            let trimmed = String::from_utf8_lossy(&out.stdout).trim().to_string();
            Ok((!trimmed.is_empty()).then_some(trimmed))
        } else {
            Ok(None)
        }
    }

    pub fn delete() -> Result<(), String> {
        let _ = Command::new("/usr/bin/security")
            .args(["delete-generic-password", "-s", SERVICE, "-a", ACCOUNT])
            .stdin(Stdio::null())
            .output();
        Ok(())
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod platform {
    pub fn store(_key: &str) -> Result<(), String> {
        Err("No platform keychain".into())
    }
    pub fn load() -> Result<Option<String>, String> {
        Err("No platform keychain".into())
    }
    pub fn delete() -> Result<(), String> {
        Ok(())
    }
}

fn keychain_store(key: &str) -> Result<(), String> {
    if std::env::var_os("SQUARE_DISABLE_KEYCHAIN").is_some() {
        return Err("Keychain disabled".into());
    }
    platform::store(key)
}

fn keychain_load() -> Result<Option<String>, String> {
    if std::env::var_os("SQUARE_DISABLE_KEYCHAIN").is_some() {
        return Err("Keychain disabled".into());
    }
    platform::load()
}

fn keychain_delete() -> Result<(), String> {
    if std::env::var_os("SQUARE_DISABLE_KEYCHAIN").is_some() {
        return Ok(());
    }
    platform::delete()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn test_paths(dir: &TempDir) -> Paths {
        Paths {
            data: dir.path().to_path_buf(),
            python: dir.path().join("python"),
        }
    }

    #[test]
    fn fallback_file_uses_private_modes_and_ignores_legacy_deepinfra() {
        let dir = TempDir::new().unwrap();
        let paths = test_paths(&dir);
        // A legacy DeepInfra credential must never authorize OpenRouter.
        private_dir(&paths.data.join("deepinfra")).unwrap();
        write_private(&paths.data.join("deepinfra/credential"), b"legacy-token\n").unwrap();
        assert!(load_key_with(&paths, false).is_none());

        let kind = store_key_with(&paths, "sk-or-v1-testkey0000000000000000", false).unwrap();
        assert_eq!(kind, StorageKind::File);
        let dir_mode = fs::metadata(paths.openrouter_dir())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let file_mode = fs::metadata(paths.openrouter_credential())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert_eq!(file_mode, 0o600);
        assert_eq!(
            load_key_with(&paths, false),
            Some(("sk-or-v1-testkey0000000000000000".into(), StorageKind::File))
        );
        delete_file_key(&paths);
        assert!(load_key_with(&paths, false).is_none());
    }

    #[test]
    fn failed_replacement_preserves_prior_connection_and_survives_restart() {
        let dir = TempDir::new().unwrap();
        let paths = test_paths(&dir);
        let original = "sk-or-v1-originalkey0000000000000000";
        assert_eq!(
            store_key_with(&paths, original, false).unwrap(),
            StorageKind::File
        );
        // A failed replacement (e.g. empty key) must leave the prior key intact.
        assert!(store_key_with(&paths, "   ", false).is_err());
        assert_eq!(
            load_key_with(&paths, false),
            Some((original.into(), StorageKind::File))
        );
        // Reconnect replaces cleanly and survives a fresh Settings/Paths load.
        let replacement = "sk-or-v1-replacedkey0000000000000000";
        assert_eq!(
            store_key_with(&paths, replacement, false).unwrap(),
            StorageKind::File
        );
        let reloaded_paths = test_paths(&dir);
        assert_eq!(
            load_key_with(&reloaded_paths, false),
            Some((replacement.into(), StorageKind::File))
        );
    }

    #[test]
    fn runtime_key_file_is_private_and_cleaned_up_on_drop_and_stale() {
        let dir = TempDir::new().unwrap();
        let paths = test_paths(&dir);
        let created_path = {
            let rt = RuntimeKeyFile::create(&paths, "sk-or-v1-runtime0000000000000000").unwrap();
            let mode = fs::metadata(rt.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            rt.path().to_path_buf()
        };
        assert!(!created_path.exists());

        // Stale file from a non-existent PID is cleaned up.
        private_dir(&paths.runtime_dir()).unwrap();
        let stale = paths.runtime_dir().join("openrouter-9999999-0.key");
        write_private(&stale, b"stale\n").unwrap();
        cleanup_stale_runtime_files(&paths);
        assert!(!stale.exists());
    }
}
