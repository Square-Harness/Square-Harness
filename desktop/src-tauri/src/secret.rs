// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Provider-specific credential storage (OS keychain, explicit private file or session) and runtime
//! key and catalog file lifecycle for the bundled harness child.
use crate::settings::{private_dir, write_private, Paths, Provider, Settings, StorageKind};
use std::fs;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static RUNTIME_SEQ: AtomicU64 = AtomicU64::new(0);

/// A private runtime file passed to the harness child by path.
/// Dropping it removes the file immediately.
pub struct RuntimeFile {
    path: PathBuf,
}

impl RuntimeFile {
    pub fn key(paths: &Paths, provider: Provider, key: &str) -> std::io::Result<Self> {
        Self::create(
            paths,
            provider,
            "key",
            format!("{}\n", key.trim()).as_bytes(),
        )
    }

    pub fn catalog(
        paths: &Paths,
        provider: Provider,
        models: &impl serde::Serialize,
    ) -> std::io::Result<Self> {
        let data = serde_json::to_vec(models).map_err(std::io::Error::other)?;
        Self::create(paths, provider, "json", &data)
    }

    fn create(
        paths: &Paths,
        provider: Provider,
        extension: &str,
        data: &[u8],
    ) -> std::io::Result<Self> {
        let dir = paths.runtime_dir();
        private_dir(&dir)?;
        let seq = RUNTIME_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!(
            "{}-{}-{seq}.{extension}",
            provider.id(),
            std::process::id()
        ));
        write_private(&path, data)?;
        Ok(Self { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for RuntimeFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Remove owned stale runtime files left behind by crashed launcher processes.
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
        // A crash between writing and renaming can leave write_private's
        // hidden staging file with the same credential and launcher PID.
        let name = name
            .strip_prefix('.')
            .and_then(|n| n.split_once(".tmp-"))
            .map_or(name, |(target, _)| target);
        let Some(rest) = name
            .strip_prefix("openrouter-")
            .or_else(|| name.strip_prefix("mistral-"))
            .or_else(|| name.strip_prefix("compatible-"))
        else {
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

fn stored_limit(provider: &str) -> usize {
    // Custom connections prefix their key with a hex SHA-256 checksum and ':'.
    if provider.starts_with("compatible-") {
        16_384 + 65
    } else {
        16_384
    }
}

fn read_file_key(path: &Path, limit: usize) -> Option<String> {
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
    file.take(limit as u64 + 1).read_to_string(&mut raw).ok()?;
    let trimmed = raw.trim().to_string();
    (!trimmed.is_empty() && trimmed.len() <= limit).then_some(trimmed)
}

fn write_file_key(paths: &Paths, provider: impl AsRef<str>, key: &str) -> Result<(), String> {
    private_dir(&paths.account_dir(provider.as_ref()))
        .map_err(|e| format!("Cannot create private credential folder: {e}"))?;
    write_private(
        &paths.credential(provider),
        format!("{}\n", key.trim()).as_bytes(),
    )
    .map_err(|e| format!("Cannot save API key file: {e}"))
}

fn delete_file_key(paths: &Paths, provider: impl AsRef<str>) -> Result<(), String> {
    match fs::remove_file(paths.credential(provider)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Cannot delete the saved key file: {error}")),
    }
}

/// A failed keychain operation must never turn into consent to save a plaintext key.
pub fn store_key(
    paths: &Paths,
    provider: impl AsRef<str>,
    key: &str,
    storage: StorageKind,
) -> Result<StorageKind, String> {
    let key = key.trim();
    if key.is_empty()
        || key.len() > stored_limit(provider.as_ref())
        || !key.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err("Invalid API key.".into());
    }
    match storage {
        StorageKind::Keychain => {
            if !keychain_enabled() || platform::store(provider.as_ref(), key).is_err() {
                return Err("Could not save to the system keychain. Unlock it or choose another available storage option.".into());
            }
            delete_file_key(paths, provider)
                .map_err(|error| format!("The key was saved in the system keychain. {error}"))?;
        }
        StorageKind::File => write_file_key(paths, provider, key)?,
        StorageKind::Session => {}
    }
    Ok(storage)
}

pub fn load_key(paths: &Paths, settings: &Settings, provider: Provider) -> Option<String> {
    let info = settings.account(provider)?;
    load_key_with(paths, provider, info.storage)
}

pub fn load_key_with(
    paths: &Paths,
    provider: impl AsRef<str>,
    storage: Option<StorageKind>,
) -> Option<String> {
    if storage == Some(StorageKind::Session) {
        return None;
    }
    if storage != Some(StorageKind::File) && keychain_enabled() {
        if let Ok(Some(key)) = platform::load(provider.as_ref()) {
            return Some(key);
        }
    }
    if storage == Some(StorageKind::Keychain) {
        return None;
    }
    read_file_key(
        &paths.credential(provider.as_ref()),
        stored_limit(provider.as_ref()),
    )
}

pub fn delete_key(
    paths: &Paths,
    provider: impl AsRef<str>,
    storage: Option<StorageKind>,
) -> Result<(), String> {
    if storage == Some(StorageKind::Session) {
        return Ok(());
    }
    delete_file_key(paths, provider.as_ref())?;
    if storage != Some(StorageKind::File) {
        if !keychain_enabled() {
            return Err("Enable keychain access to remove this key.".into());
        }
        platform::delete(provider.as_ref())?;
    }
    Ok(())
}

fn keychain_enabled() -> bool {
    std::env::var_os("SQUARE_DISABLE_KEYCHAIN").is_none()
}

#[cfg(target_os = "linux")]
mod platform {
    use crate::settings::application_id;
    use std::collections::HashMap;
    use zbus::blocking::Connection;
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

    const BUS_NAME: &str = "org.freedesktop.secrets";
    const SERVICE_PATH: &str = "/org/freedesktop/secrets";
    const DEFAULT_COLLECTION: &str = "/org/freedesktop/secrets/aliases/default";

    fn attrs(provider: &str) -> HashMap<&'static str, &str> {
        HashMap::from([("application", application_id()), ("account", provider)])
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

    pub fn store(provider: &str, key: &str) -> Result<(), String> {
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
            props.insert(
                "org.freedesktop.Secret.Item.Label",
                Value::from(match provider {
                    "openrouter" => "Square Harness OpenRouter API Key",
                    "mistral" => "Square Harness Mistral API Key",
                    _ => "Square Harness Compatible API Key",
                }),
            );
            props.insert(
                "org.freedesktop.Secret.Item.Attributes",
                Value::from(attrs(provider)),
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

    pub fn load(provider: &str) -> Result<Option<String>, String> {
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
                .call("SearchItems", &(attrs(provider),))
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

    pub fn delete(provider: &str) -> Result<(), String> {
        let conn = Connection::session().map_err(|e| e.to_string())?;
        let svc = zbus::blocking::Proxy::new(
            &conn,
            BUS_NAME,
            SERVICE_PATH,
            "org.freedesktop.Secret.Service",
        )
        .map_err(|e| e.to_string())?;
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) = svc
            .call("SearchItems", &(attrs(provider),))
            .map_err(|e| e.to_string())?;
        for path in unlocked.into_iter().chain(locked.into_iter()) {
            let item = zbus::blocking::Proxy::new(
                &conn,
                BUS_NAME,
                path.as_str(),
                "org.freedesktop.Secret.Item",
            )
            .map_err(|e| e.to_string())?;
            let prompt: OwnedObjectPath = item.call("Delete", &()).map_err(|e| e.to_string())?;
            if prompt.as_str() != "/" {
                return Err("Unlock the keychain and try forgetting the key again.".into());
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use crate::settings::application_id;
    use std::io::Write;
    use std::process::{Command, Stdio};

    pub fn store(provider: &str, key: &str) -> Result<(), String> {
        // Use `security -i` on stdin so the key never appears in process argv.
        let mut child = Command::new("/usr/bin/security")
            .arg("-i")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let escaped = key.replace('\\', "\\\\").replace('"', "\\\"");
        let account = provider;
        let service = application_id();
        let cmd =
            format!("add-generic-password -U -s \"{service}\" -a \"{account}\" -w \"{escaped}\"\n");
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

    pub fn load(provider: &str) -> Result<Option<String>, String> {
        let out = Command::new("/usr/bin/security")
            .args([
                "find-generic-password",
                "-s",
                application_id(),
                "-a",
                provider,
                "-w",
            ])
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

    pub fn delete(provider: &str) -> Result<(), String> {
        let out = Command::new("/usr/bin/security")
            .args([
                "delete-generic-password",
                "-s",
                application_id(),
                "-a",
                provider,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|e| e.to_string())?;
        // macOS security returns the low byte of errSecItemNotFound (-25300).
        if out.status.success() || out.status.code() == Some(44) {
            Ok(())
        } else {
            Err("Cannot remove the saved key from Keychain.".into())
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod platform {
    pub fn store(_provider: &str, _key: &str) -> Result<(), String> {
        Err("No platform keychain".into())
    }
    pub fn load(_provider: &str) -> Result<Option<String>, String> {
        Err("No platform keychain".into())
    }
    pub fn delete(_provider: &str) -> Result<(), String> {
        Ok(())
    }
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
        let provider = Provider::OpenRouter;
        // A legacy DeepInfra credential must never authorize OpenRouter.
        private_dir(&paths.data.join("deepinfra")).unwrap();
        write_private(&paths.data.join("deepinfra/credential"), b"legacy-token\n").unwrap();
        assert!(load_key_with(&paths, provider, Some(StorageKind::File)).is_none());

        let kind = store_key(
            &paths,
            provider,
            "sk-or-v1-testkey0000000000000000",
            StorageKind::File,
        )
        .unwrap();
        assert_eq!(kind, StorageKind::File);
        let dir_mode = fs::metadata(paths.account_dir(provider))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        let file_mode = fs::metadata(paths.credential(provider))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert_eq!(file_mode, 0o600);
        assert_eq!(
            load_key_with(&paths, provider, Some(StorageKind::File)),
            Some("sk-or-v1-testkey0000000000000000".into())
        );
        delete_file_key(&paths, provider).unwrap();
        assert!(load_key_with(&paths, provider, Some(StorageKind::File)).is_none());
    }

    #[test]
    fn failed_replacement_preserves_prior_connection_and_survives_restart() {
        let dir = TempDir::new().unwrap();
        let paths = test_paths(&dir);
        let provider = Provider::OpenRouter;
        let original = "sk-or-v1-originalkey0000000000000000";
        assert_eq!(
            store_key(&paths, provider, original, StorageKind::File).unwrap(),
            StorageKind::File
        );
        // A failed replacement (e.g. empty key) must leave the prior key intact.
        assert!(store_key(&paths, provider, "   ", StorageKind::File).is_err());
        assert_eq!(
            load_key_with(&paths, provider, Some(StorageKind::File)),
            Some(original.into())
        );
        // Reconnect replaces cleanly and survives a fresh Settings/Paths load.
        let replacement = "sk-or-v1-replacedkey0000000000000000";
        assert_eq!(
            store_key(&paths, provider, replacement, StorageKind::File).unwrap(),
            StorageKind::File
        );
        let reloaded_paths = test_paths(&dir);
        assert_eq!(
            load_key_with(&reloaded_paths, provider, Some(StorageKind::File)),
            Some(replacement.into())
        );
    }

    #[test]
    fn runtime_key_file_is_private_and_cleaned_up_on_drop_and_stale() {
        let dir = TempDir::new().unwrap();
        let paths = test_paths(&dir);
        let provider = Provider::OpenRouter;
        let created_path = {
            let rt =
                RuntimeFile::key(&paths, provider, "sk-or-v1-runtime0000000000000000").unwrap();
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
