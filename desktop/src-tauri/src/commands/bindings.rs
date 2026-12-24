// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! A link changes the working directory of a conversation, never the storage
//! workspace. Only the signed picker can establish it. The private socket
//! observes an opaque generation pinned to a turn, never a reusable grant.
use super::{new_epoch, permissions, visible, Commands, Folder, Mode, Session};
use crate::{restricted, settings};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const RECONNECT: &str = "The linked folder is unavailable or changed. Reconnect it or unlink it before sending a new command.";
const STALE: &str = "This conversation's folder changed. Review it and send a new message.";

#[derive(Clone)]
pub(super) struct Binding {
    pub root: Folder,
    pub linked: bool,
    pub disconnected: bool,
    // Computed by context on each lookup, together with the folder checks.
    pub can_elevate: bool,
    pub id: String,
    // Durable comparison only. The session ID above is still required on
    // the private socket for a command, even after a successful restore.
    pub revision: String,
}

pub(super) struct Selection {
    token: String,
    folder: Folder,
    epoch: String,
    mode: Mode,
    allow_edits: bool,
}

// One owner-only file per workspace and chat. The saved identity is checked
// again against the native profile, picker rules and directory on restore.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    storage: Folder,
    chat: String,
    folder: Option<Folder>,
    revision: String,
}

fn location(profile: &Path, storage: &Folder, chat: &str) -> PathBuf {
    let digest = Sha256::new()
        .chain_update(storage.path.as_os_str().as_encoded_bytes())
        .chain_update([0])
        .chain_update(chat.as_bytes())
        .finalize();
    profile.join(format!("folder-v1-{digest:x}.json"))
}

fn unlink(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Cannot unlink this folder: {e}")),
    }
}

fn restore(profile: &Path, storage: &Folder, chat: &str) -> Result<Option<Record>, ()> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(location(profile, storage, chat))
    {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    let info = file.metadata().map_err(|_| ())?;
    if !info.is_file()
        || info.uid() != unsafe { libc::geteuid() }
        || info.mode() & 0o077 != 0
        || info.nlink() != 1
    {
        return Err(());
    }
    let mut saved: Record = serde_json::from_reader(file).map_err(|_| ())?;
    if saved.storage.key() != storage.key()
        || saved.chat != chat
        || saved.revision.parse::<u128>().is_err()
    {
        return Err(());
    }
    // Follow the same folder to its current mount. A replaced one keeps its saved identity and
    // fails the checks on every use.
    if let Some(folder) = &mut saved.folder {
        if let Ok(now) = Folder::resolve(&folder.path) {
            if now.key() == folder.key() {
                *folder = now;
            }
        }
    }
    Ok(Some(saved))
}

fn check(profile: &Path, storage: &Folder, folder: &Folder) -> Result<(), String> {
    permissions::eligible(profile, folder)?;
    let path = &folder.path;
    // A clone under storage is useful. Storage itself, its ancestors and
    // Square's managed notebook tree must never become checkout targets.
    if storage.path.starts_with(path) || path.starts_with(storage.path.join("projects")) {
        return Err(
            "Choose a folder separate from Square storage and its project notebooks.".into(),
        );
    }
    let broad_roots = [
        "/var",
        "/tmp",
        "/private",
        "/private/var",
        "/private/tmp",
        "/var/tmp",
        "/private/var/tmp",
        "/opt",
        "/mnt",
        "/Volumes",
        "/Users",
        "/home",
    ];
    let system = [
        "/dev",
        "/proc",
        "/sys",
        "/run",
        "/etc",
        "/private/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/System",
        "/Library",
    ];
    let library = settings::home()
        .canonicalize()
        .map_err(|_| RECONNECT)?
        .join("Library");
    // The user's own files on a removable disk or in a cloud folder: Linux mounts disks under
    // /run/media/<user>/<disk>, and macOS keeps cloud folders under Library.
    let inside = |parent: &Path, levels: usize| {
        path.strip_prefix(parent)
            .is_ok_and(|rest| rest.components().count() > levels)
    };
    if broad_roots.iter().any(|dir| path == Path::new(dir))
        || (system.iter().any(|dir| path.starts_with(dir)) && !inside(Path::new("/run/media"), 2))
        || (cfg!(target_os = "macos")
            && path.starts_with(&library)
            && !inside(&library.join("CloudStorage"), 1)
            && !inside(&library.join("Mobile Documents/com~apple~CloudDocs"), 0))
    {
        return Err("Choose a project folder outside system and private application data.".into());
    }
    Ok(())
}

fn branch(folder: &Folder) -> Option<String> {
    restricted::head_branch(&folder.open().ok()?).filter(|name| visible(name, false))
}

impl Binding {
    pub fn branch(&self) -> Option<String> {
        if self.linked && !self.disconnected {
            branch(&self.root)
        } else {
            None
        }
    }
}

impl Session {
    // Only called after check() has validated the selected folder.
    fn preview_mode(&self) -> (Mode, bool) {
        if self.recipient.authenticated {
            (self.permissions.mode(), self.permissions.edits())
        } else {
            (Mode::Ask, false)
        }
    }

    // All unlinked conversations start on the storage root with the same
    // initial epoch, including a new composer before its chat ID exists.
    pub(super) fn context(&mut self, chat: &str) -> Result<Binding, String> {
        let storage = self.root.as_ref().ok_or("Choose a workspace first.")?;
        if self.closed || self.deleted.contains(chat) {
            return Err("The desktop conversation ended.".into());
        }
        if !self.bindings.contains_key(chat) {
            let saved = restore(&self.profile, storage, chat);
            let disconnected = saved.is_err();
            let (folder, revision) = match saved.ok().flatten() {
                Some(record) => (record.folder, record.revision),
                None => (None, "workspace".to_owned()),
            };
            let linked = disconnected || folder.is_some();
            let scope = Binding {
                disconnected,
                can_elevate: false,
                root: folder.unwrap_or_else(|| storage.clone()),
                linked,
                revision,
                id: if linked {
                    new_epoch()?
                } else {
                    self.epoch.clone()
                },
            };
            self.bindings.insert(chat.to_owned(), scope);
        }
        let mut scope = self.bindings[chat].clone();
        if !scope.disconnected {
            if scope.linked && check(&self.profile, storage, &scope.root).is_err() {
                scope.disconnected = true;
                self.replace(chat, Some(scope.clone()));
            } else if !scope.linked {
                scope.root.open()?;
            }
        }
        scope.can_elevate = !scope.disconnected
            && self.recipient.authenticated
            && (scope.linked || permissions::eligible(&self.profile, &scope.root).is_ok());
        Ok(scope)
    }

    pub(super) fn epoch(&self, scope: &Binding) -> String {
        // Keep the command preference generation separate from the
        // conversation's folder pin. Both must match the submitted message.
        format!(
            "{:x}",
            Sha256::digest(format!(
                "{}:{}:{}:{}",
                scope.id, self.mode_epoch, scope.disconnected, scope.can_elevate
            ))
        )
    }

    pub(super) fn pin(&mut self, chat: &str, turn: String) -> Result<Binding, String> {
        if chat.is_empty() || turn.is_empty() {
            return Err("Missing conversation or turn.".into());
        }
        let scope = self.context(chat)?;
        let pinned = self
            .pinned
            .entry((chat.to_owned(), turn))
            .or_insert_with(|| scope.id.clone());
        if scope.disconnected {
            return Err(RECONNECT.into());
        }
        if pinned != &scope.id {
            return Err(STALE.into());
        }
        Ok(scope)
    }

    fn replace(&mut self, chat: &str, next: Option<Binding>) {
        self.bindings.remove(chat);
        if let Some(binding) = next {
            self.bindings.insert(chat.to_owned(), binding);
        }
        self.selections.remove(chat);
        // Keep pins even after detach. A late follow-up from the original
        // turn cannot acquire the default workspace or the replacement.
        self.turns.retain(|(id, _), _| id != chat);
        for job in &self.jobs {
            let mut j = job.lock().unwrap();
            if j.chat == chat {
                j.revoke();
            }
        }
    }

    // Called after chat deletion. This operation cannot pick a new folder,
    // restore an existing grant, or remove anything under a checkout.
    pub(super) fn forget(&mut self, chat: &str) -> Result<(), String> {
        if self.closed || chat.is_empty() {
            return Err("No active desktop conversation.".into());
        }
        if self.jobs.iter().any(|job| {
            let j = job.lock().unwrap();
            j.chat == chat && j.active()
        }) {
            return Err("This conversation still has active commands.".into());
        }
        let storage = self.root.as_ref().ok_or("Choose a workspace first.")?;
        let file = location(&self.profile, storage, chat);
        self.deleted.insert(chat.to_owned());
        self.replace(chat, None);
        self.pending.remove(chat);
        self.pinned.retain(|(id, _), _| id != chat);
        self.jobs.retain(|job| job.lock().unwrap().chat != chat);
        unlink(&file)
    }

    fn for_pick(&mut self, chat: &str, epoch: &str) -> Result<Binding, String> {
        if chat.is_empty() {
            return Err("Start a conversation before linking a folder.".into());
        }
        let scope = self.context(chat)?;
        if self.epoch(&scope) != epoch {
            return Err(STALE.into());
        }
        Ok(scope)
    }
}

impl Commands {
    /// Resolve the current checkout natively. The renderer cannot supply a path.
    pub fn linked_directory(&self, chat: &str, epoch: &str) -> Result<PathBuf, String> {
        let scope = self.inner.lock().unwrap().for_pick(chat, epoch)?;
        if !scope.linked || scope.disconnected {
            return Err("Reconnect the folder in this conversation first.".into());
        }
        scope.root.open()?;
        Ok(scope.root.path)
    }

    /// The item that a reply names, in the linked folder, and whether the Square workspace has one
    /// at the same place. The page supplies a relative name only, and nothing is opened or read.
    pub fn linked_item(
        &self,
        chat: &str,
        epoch: &str,
        name: &str,
    ) -> Result<(Option<PathBuf>, bool), String> {
        let folder = self.linked_directory(chat, epoch)?;
        let storage = self.inner.lock().unwrap().root.clone();
        // A reply can end a file name with a line: `src/main.py:12` or `src/main.py:12-20`.
        let mut bare = name;
        while let Some((file, line)) = bare.rsplit_once(':') {
            if !line.chars().all(|c| c.is_ascii_digit() || c == '-') {
                break;
            }
            bare = file;
        }
        let inside = |root: &Path, name: &str| {
            let relative = Path::new(name);
            let plain = relative
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)));
            (visible(name, false) && plain)
                .then(|| root.join(relative).canonicalize().ok())
                .flatten()
                .filter(|path| path.starts_with(root))
        };
        let find = |root: &Path| inside(root, name).or_else(|| inside(root, bare));
        Ok((
            find(&folder),
            storage.is_some_and(|root| find(&root.path).is_some()),
        ))
    }

    pub fn picker_start(&self, chat: &str, epoch: &str) -> Result<PathBuf, String> {
        let mut s = self.inner.lock().unwrap();
        let scope = s.for_pick(chat, epoch)?;
        s.selections.remove(chat);
        if scope.disconnected {
            return Ok(settings::home());
        }
        Ok(scope.root.path)
    }

    pub fn picked(&self, chat: &str, epoch: &str, path: &Path) -> Result<Value, String> {
        let mut s = self.inner.lock().unwrap();
        s.for_pick(chat, epoch)?;
        let folder = Folder::resolve(path)?;
        let storage = s.root.as_ref().ok_or("Choose a workspace first.")?;
        check(&s.profile, storage, &folder)?;
        let (mode, allow_edits) = s.preview_mode();
        let token = new_epoch()?;
        let preview = json!({"path":folder.path,"branch":branch(&folder),"token":token,
            "mode":mode, "allow_edits":allow_edits, "inside_storage":folder.path.starts_with(&storage.path)});
        s.selections.insert(
            chat.to_owned(),
            Selection {
                folder,
                token,
                mode,
                allow_edits,
                epoch: epoch.to_owned(),
            },
        );
        Ok(preview)
    }

    pub fn link(&self, chat: &str, epoch: &str, token: Option<String>) -> Result<(), String> {
        let mut s = self.inner.lock().unwrap();
        s.for_pick(chat, epoch)?;
        let selection = s.selections.remove(chat);
        let storage = s.root.as_ref().ok_or("Choose a workspace first.")?;
        storage.open()?;
        let path = location(&s.profile, storage, chat);
        let id = new_epoch()?;
        let folder = if let Some(token) = token {
            let selection = selection
                .filter(|p| p.epoch == epoch && p.token == token)
                .ok_or("Choose the folder again.")?;
            let root = selection.folder;
            check(&s.profile, storage, &root)?;
            if (selection.mode, selection.allow_edits) != s.preview_mode() {
                return Err("Folder permissions changed. Choose the folder again.".into());
            }
            Some(root)
        } else {
            None
        };
        // Even an unlink rotates the revision. Otherwise an old workspace
        // turn could become current again after link, unlink and restart.
        let record = Record {
            storage: storage.clone(),
            chat: chat.to_owned(),
            folder,
            revision: new_epoch()?,
        };
        settings::write_private(
            &path,
            &serde_json::to_vec(&record).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("Cannot save the folder link: {e}"))?;
        let next = Binding {
            linked: record.folder.is_some(),
            root: record.folder.unwrap_or(record.storage),
            disconnected: false,
            can_elevate: false,
            revision: record.revision,
            id,
        };
        s.replace(chat, Some(next));
        drop(s);
        self.changed();
        Ok(())
    }
}
