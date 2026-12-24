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
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufReader, ErrorKind};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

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

// A folder once linked, for the menu that proposes it again. It grants
// nothing: choosing it goes through the same preview and link as the system's
// picker. One owner-only file per path, so that a damaged one hides no other.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Recent {
    folder: Folder,
    linked_ms: u64,
}

fn recent(profile: &Path, folder: &Folder) -> PathBuf {
    let digest = Sha256::digest(folder.path.as_os_str().as_encoded_bytes());
    profile.join(format!("recent-v1-{digest:x}.json"))
}

fn remember(profile: &Path, folder: &Folder, linked_ms: u64) -> Result<(), String> {
    let record = Recent {
        folder: folder.clone(),
        linked_ms,
    };
    let bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
    settings::write_private(&recent(profile, folder), &bytes).map_err(|e| e.to_string())
}

/// Names one folder in the menu: this path, and this very directory there.
fn identifier(folder: &Folder) -> String {
    folder.key().expect("a displayable path serializes")
}

/// Where a folder is, to tell it from another one of the same name.
fn place(path: &Path, home: &Path) -> String {
    let parent = path.parent().unwrap_or(path);
    match parent.strip_prefix(home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".into(),
        Ok(rest) => format!("~/{}", rest.display()),
        Err(_) => parent.display().to_string(),
    }
}

struct Known {
    folder: Folder,
    linked_ms: u64,
    chats: usize,
}

/// Every folder in the records, with how many of the given conversations are
/// linked to it. Those linked before there were recents are known by their
/// links. A record that cannot be read leaves out its own folder only.
fn known(profile: &Path, storage: &Folder, chats: &HashSet<&str>) -> Vec<Known> {
    let mut found: HashMap<String, Known> = HashMap::new();
    let Ok(files) = fs::read_dir(profile) else {
        return Vec::new();
    };
    for path in files.flatten().map(|entry| entry.path()) {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let link = name.starts_with("folder-v1-");
        if !link && !name.starts_with("recent-v1-") {
            continue;
        }
        let Some(file) = permissions::private_file(&path) else {
            continue;
        };
        let saved_ms = file
            .metadata()
            .and_then(|info| info.modified())
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |time| time.as_millis() as u64);
        let file = BufReader::new(file);
        let (folder, linked_ms, counted) = if link {
            let Ok(saved) = serde_json::from_reader::<_, Record>(file) else {
                continue;
            };
            if location(profile, &saved.storage, &saved.chat) != path {
                continue;
            }
            let counted =
                saved.storage.key() == storage.key() && chats.contains(saved.chat.as_str());
            let Some(folder) = saved.folder else {
                continue;
            };
            (folder, saved_ms, counted)
        } else {
            let Ok(saved) = serde_json::from_reader::<_, Recent>(file) else {
                continue;
            };
            if recent(profile, &saved.folder) != path {
                continue;
            }
            (saved.folder, saved.linked_ms, false)
        };
        let entry = found.entry(identifier(&folder)).or_insert(Known {
            folder,
            linked_ms,
            chats: 0,
        });
        entry.linked_ms = entry.linked_ms.max(linked_ms);
        entry.chats += usize::from(counted);
    }
    found.into_values().collect()
}

/// Whether this folder could be linked. It opens none of them: that could make
/// the system ask for access to places the user did not choose.
fn available(profile: &Path, storage: &Folder, folder: &Folder) -> bool {
    folder.current().is_some()
        && permissions::eligible_path(profile, &folder.path).is_ok()
        && separate(storage, &folder.path).is_ok()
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
    separate(storage, &folder.path)
}

fn separate(storage: &Folder, path: &Path) -> Result<(), String> {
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
        self.left.retain(|_, (id, _)| id != chat);
        self.jobs.retain(|job| job.lock().unwrap().chat != chat);
        unlink(&file)
    }

    /// The one-use preview of a folder, before the user confirms its link.
    fn preview(&mut self, chat: &str, epoch: &str, folder: Folder) -> Result<Value, String> {
        let storage = self.root.as_ref().ok_or("Choose a workspace first.")?;
        check(&self.profile, storage, &folder)?;
        let (mode, allow_edits) = self.preview_mode();
        let token = new_epoch()?;
        let preview = json!({"path":folder.path,"branch":branch(&folder),"token":token,
            "mode":mode, "allow_edits":allow_edits, "inside_storage":folder.path.starts_with(&storage.path)});
        self.selections.insert(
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

    /// The folder of a revision that this session linked, and its conversation: linked now, or left since. Kept in memory
    /// only, as the unsaved texts are.
    pub(super) fn placed(&self, revision: &str) -> Option<(String, Folder)> {
        let now = self
            .bindings
            .iter()
            .find(|(_, b)| b.linked && !b.disconnected && b.revision == revision);
        now.map(|(chat, b)| (chat.clone(), b.root.clone()))
            .or_else(|| self.left.get(revision).cloned())
    }

    /// This very folder is still there, may still be linked, and its conversation still exists.
    pub(super) fn reachable(&self, chat: &str, folder: &Folder) -> Result<(), String> {
        let storage = self.root.as_ref().ok_or("Choose a workspace first.")?;
        if self.closed || self.deleted.contains(chat) {
            return Err("The desktop conversation ended.".into());
        }
        folder.open()?;
        check(&self.profile, storage, folder)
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

    /// One item of the linked folder, for the file manager. The page supplies a relative path only.
    pub fn linked_entry(&self, chat: &str, epoch: &str, path: &str) -> Result<PathBuf, String> {
        self.linked_directory(chat, epoch)?;
        let root = self.inner.lock().unwrap().for_pick(chat, epoch)?.root;
        crate::trash::inside(&root.path, &root.open()?, path)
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
        s.preview(chat, epoch, Folder::resolve(path)?)
    }

    /// The folders to propose for this conversation: those linked to the other
    /// conversations of its project, then the rest, the last linked first.
    /// `project` comes from the page and only sorts them.
    pub fn folders(&self, chat: &str, epoch: &str, project: &[String]) -> Result<Value, String> {
        let (profile, storage, linked) = {
            let mut s = self.inner.lock().unwrap();
            let scope = s.for_pick(chat, epoch)?;
            let storage = s.root.clone().ok_or("Choose a workspace first.")?;
            let linked = (scope.linked && !scope.disconnected).then_some(scope.root);
            (s.profile.clone(), storage, linked)
        };
        // A disk that answers slowly must not hold up the other conversations.
        let others = project.iter().map(String::as_str).filter(|id| *id != chat);
        let mut all = known(&profile, &storage, &others.collect());
        let linked = linked.as_ref().map(identifier);
        all.retain(|k| Some(identifier(&k.folder)) != linked);
        all.retain(|k| available(&profile, &storage, &k.folder));
        all.sort_by(|a, b| (b.linked_ms, &a.folder.path).cmp(&(a.linked_ms, &b.folder.path)));
        let home = settings::home();
        let home = home.canonicalize().unwrap_or(home);
        let view = |k: &Known| {
            json!({"id":identifier(&k.folder), "path":k.folder.path, "place":place(&k.folder.path, &home),
                "linked_ms":k.linked_ms, "chats":(k.chats > 0).then_some(k.chats),
                "inside_storage":k.folder.path.starts_with(&storage.path)})
        };
        let (project, recent): (Vec<_>, Vec<_>) = all.iter().partition(|k| k.chats > 0);
        Ok(json!({"project":project.into_iter().map(view).collect::<Vec<_>>(),
            "recent":recent.into_iter().map(view).collect::<Vec<_>>()}))
    }

    /// Choose one of them. Same preview, same checks as the system's picker.
    /// `path` is what the card showed for this `id`: both must name one folder.
    pub fn known(&self, chat: &str, epoch: &str, id: &str, path: &Path) -> Result<Value, String> {
        let (profile, storage) = {
            let mut s = self.inner.lock().unwrap();
            s.for_pick(chat, epoch)?;
            let storage = s.root.clone().ok_or("Choose a workspace first.")?;
            (s.profile.clone(), storage)
        };
        let folder = known(&profile, &storage, &HashSet::new())
            .into_iter()
            .map(|k| k.folder)
            .find(|folder| folder.path == path && identifier(folder) == id)
            .and_then(|folder| folder.current())
            .ok_or("This folder moved or changed. Use Explore… to choose it again.")?;
        let mut s = self.inner.lock().unwrap();
        s.for_pick(chat, epoch)?;
        s.preview(chat, epoch, folder)
            .map_err(|e| format!("This folder cannot be linked now. {e}"))
    }

    /// Choose a repository inside the linked folder. The page supplies a relative path only, and it must lead to a
    /// repository there. Same preview, same checks as the system's picker.
    pub fn nested(&self, chat: &str, epoch: &str, path: &str) -> Result<Value, String> {
        let changed = "The folder changed. Try again.";
        self.linked_directory(chat, epoch)?;
        let root = self.inner.lock().unwrap().for_pick(chat, epoch)?.root;
        let found = crate::trash::repository(&root.open()?, path)?;
        let folder = Folder::resolve(&root.path.join(path))?;
        if folder.identity != found || !folder.path.starts_with(&root.path) {
            return Err(changed.into());
        }
        let mut s = self.inner.lock().unwrap();
        s.for_pick(chat, epoch)?;
        s.preview(chat, epoch, folder)
    }

    pub fn link(&self, chat: &str, epoch: &str, token: Option<String>) -> Result<(), String> {
        let mut s = self.inner.lock().unwrap();
        s.for_pick(chat, epoch)?;
        let selection = s.selections.remove(chat);
        let storage = s.root.as_ref().ok_or("Choose a workspace first.")?;
        storage.open()?;
        let path = location(&s.profile, storage, chat);
        let left = s.bindings.get(chat).filter(|b| b.linked && !b.disconnected);
        let left = left.map(|b| (b.revision.clone(), b.root.clone()));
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
        if let Some((revision, folder)) = left.clone() {
            s.left.insert(revision, (chat.to_owned(), folder));
        }
        let left = left.map(|(_, folder)| folder);
        // The link is made. A recent that cannot be saved is only not proposed.
        // The folder left may come from before there were recents.
        let now = super::now_ms() as u64;
        let left = left.filter(|folder| !recent(&s.profile, folder).exists());
        for folder in left.iter().chain(&record.folder) {
            if let Err(error) = remember(&s.profile, folder, now) {
                eprintln!("Cannot remember a linked folder: {error}");
            }
        }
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
