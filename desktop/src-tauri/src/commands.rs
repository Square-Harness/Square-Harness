// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! The isolated desktop Python child may propose work and observe its own jobs.
//! The private socket protocol deliberately has no way to approve a proposal.
mod bindings;
mod changes;
mod checks;
mod git;
mod permissions;
mod snapshot;
use crate::{automatic, github_reads::Login, host_process};
use bindings::{Binding, Selection};
use checks::{Activity, Evidence};
pub use permissions::Mode;
pub(crate) use permissions::ReadAccess;
use permissions::{Permissions, Recipient};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
#[cfg(target_os = "macos")]
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: String,
    chat: String,
    model: String,
    action: String,
    #[serde(default)]
    proposal: Option<Proposal>,
    workspace: Option<PathBuf>,
    turn: Option<String>,
    submission: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    #[serde(default)]
    title: String,
    #[serde(default)]
    turn_id: String,
    #[serde(default)]
    call_id: String,
    #[serde(default)]
    workspace: PathBuf,
    binding: String,
    #[serde(default)]
    eligible: bool,
    #[serde(default)]
    review_reason: Option<String>,
    /// The user ruled out the web for this turn, or no plan says whether they did.
    #[serde(default)]
    offline_only: bool,
    /// This command cannot work without the network, so the user decides.
    #[serde(default)]
    needs_network: bool,
    command: String,
    reason: String,
    workdir: PathBuf,
    background: bool,
    output_bytes: usize,
    #[serde(default)]
    check: bool,
    #[serde(default)]
    inputs: Vec<String>,
    #[serde(default)]
    observed_inputs: Vec<String>,
}

impl Proposal {
    /// The command asks for the network in a message that ruled it out.
    fn against_offline(&self) -> bool {
        self.offline_only && self.needs_network
    }
}

#[derive(Clone, Hash, PartialEq, Eq, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Folder {
    path: PathBuf,
    identity: (u64, u64),
    mark: Option<String>,
    /// Creation time in nanoseconds. It only counts without a mark.
    created: Option<u64>,
}

fn created(info: &std::fs::Metadata) -> Option<u64> {
    let age = info.created().ok()?.duration_since(UNIX_EPOCH).ok()?;
    u64::try_from(age.as_nanos()).ok()
}

/// What still tells this folder from another one after its volume is mounted again: the volume's
/// own identifier, which completes the file number. The creation time would not do, since any
/// program can reset it, as unpacking an archive does. Only a volume that promises lasting file
/// numbers has a mark: exFAT and FAT give the number of a deleted folder to the next one.
#[cfg(target_os = "macos")]
fn mark(folder: &File) -> Option<String> {
    let folder = folder.as_raw_fd();
    volume_mark(|query, reply, size| unsafe { libc::fgetattrlist(folder, query, reply, size, 0) })
}

/// The same from a path, without opening the folder.
#[cfg(target_os = "macos")]
fn mark_at(path: &Path) -> Option<String> {
    let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).ok()?;
    volume_mark(|query, reply, size| unsafe {
        libc::getattrlist(path.as_ptr(), query, reply, size, 0)
    })
}

#[cfg(target_os = "macos")]
fn volume_mark(
    ask: impl FnOnce(*mut libc::c_void, *mut libc::c_void, usize) -> libc::c_int,
) -> Option<String> {
    #[repr(C, packed(4))]
    struct Reply {
        size: u32,
        offered: [u32; 4],
        known: [u32; 4],
        volume: [u8; 16],
    }
    let mut query: libc::attrlist = unsafe { std::mem::zeroed() };
    query.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
    query.volattr = libc::ATTR_VOL_INFO | libc::ATTR_VOL_CAPABILITIES | libc::ATTR_VOL_UUID;
    let mut reply: Reply = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<Reply>();
    let status = ask(
        std::ptr::from_mut(&mut query).cast(),
        std::ptr::from_mut(&mut reply).cast(),
        size,
    );
    let lasting = reply.offered[0] & reply.known[0] & libc::VOL_CAP_FMT_PERSISTENTOBJECTIDS != 0;
    let volume = reply.volume;
    (status == 0 && reply.size as usize == size && lasting && volume != [0; 16])
        .then(|| format!("{:032x}", u128::from_be_bytes(volume)))
}

/// Linux reuses file numbers, but nothing can change a creation time.
#[cfg(not(target_os = "macos"))]
fn mark(folder: &File) -> Option<String> {
    Some(created(&folder.metadata().ok()?)?.to_string())
}

#[cfg(not(target_os = "macos"))]
fn mark_at(path: &Path) -> Option<String> {
    Some(created(&path.metadata().ok()?)?.to_string())
}

fn visible(text: &str, multiline: bool) -> bool {
    !text.trim().is_empty()
        && text.chars().all(|c| {
            (multiline && matches!(c, '\n' | '\t'))
                || !(c.is_control()
                    || matches!(c, '\u{061c}' | '\u{200b}'..='\u{200f}' |
          '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}'))
        })
}

impl Folder {
    fn resolve(path: &Path) -> Result<Self, String> {
        if !path.is_absolute() {
            return Err("Choose an absolute working folder.".into());
        }
        let path = path
            .canonicalize()
            .map_err(|_| "Choose an existing working folder.")?;
        let folder = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY)
            .open(&path)
            .map_err(|_| "Cannot inspect that folder.")?;
        let info = folder
            .metadata()
            .map_err(|_| "Cannot inspect that folder.")?;
        if !path.to_str().is_some_and(|s| visible(s, false)) {
            return Err("Choose a folder with a displayable path.".into());
        }
        Ok(Self {
            path,
            identity: (info.dev(), info.ino()),
            mark: mark(&folder),
            created: created(&info),
        })
    }

    /// The folder of a saved record as it is mounted now, if it is still that one. This looks at
    /// names and identities only: opening a folder can make the system ask the user for access.
    fn current(&self) -> Option<Self> {
        let info = self.path.metadata().ok()?;
        let now = Self {
            path: self.path.canonicalize().ok()?,
            identity: (info.dev(), info.ino()),
            mark: mark_at(&self.path),
            created: created(&info),
        };
        (info.is_dir() && now.key() == self.key()).then_some(now)
    }

    /// Names this folder in saved records, now and after a restart. A volume can get another
    /// device number each time it is mounted, so that number only counts if there is nothing
    /// better.
    fn key(&self) -> Result<String, String> {
        let mount = self
            .mark
            .is_none()
            .then_some((self.identity.0, self.created));
        let data = serde_json::to_vec(&(&self.path, self.identity.1, &self.mark, mount));
        Ok(format!(
            "{:x}",
            Sha256::digest(data.map_err(|e| e.to_string())?)
        ))
    }

    fn open(&self) -> Result<File, String> {
        let changed = "The working folder changed. Request the command again.";
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&self.path)
            .map_err(|_| changed)?;
        self.verify(&file)?;
        Ok(file)
    }

    fn verify(&self, file: &File) -> Result<(), String> {
        let changed = "The working folder changed. Request the command again.";
        let info = file.metadata().map_err(|_| changed)?;
        if self.identity != (info.dev(), info.ino())
            || self.mark != mark(file)
            || self.mark.is_none() && self.created != created(&info)
            || self.path.canonicalize().ok().as_ref() != Some(&self.path)
        {
            return Err(changed.into());
        }
        Ok(())
    }
}

struct Job {
    id: String,
    chat: String,
    model: String,
    proposal: Proposal,
    root: Folder,
    folder_revision: String,
    epoch: String,
    folder: Folder,
    revoked: Arc<AtomicBool>,
    cancel: Arc<AtomicBool>,
    released: bool,
    status: &'static str,
    output: VecDeque<u8>,
    omitted_bytes: u64,
    exit_code: Option<i32>,
    started: Option<Instant>,
    started_at_ms: Option<u128>,
    ended_at_ms: Option<u128>,
    elapsed_ms: Option<u128>,
    evidence: Evidence,
    tracked_changes: Vec<String>,
    automatic: bool,
    is_clone: bool,
    full: bool,
    offline: bool,
    policy_reason: String,
    /// Waits only because Ask first asks for every command.
    ask_first: bool,
    worker_active: bool,
}

impl Job {
    fn active(&self) -> bool {
        // Stop is asynchronous. Wait for the command group to finish cleanup.
        self.status == "pending" || self.worker_active
    }

    fn append(&mut self, data: &[u8]) {
        // Bound display/model history only. The child keeps running and both pipes keep draining.
        let limit = self.proposal.output_bytes;
        let excess = (self.output.len() + data.len()).saturating_sub(limit);
        self.omitted_bytes = self.omitted_bytes.saturating_add(excess as u64);
        self.output.drain(..excess.min(self.output.len()));
        self.output
            .extend(&data[data.len().saturating_sub(limit)..]);
    }

    fn view(&mut self, include_output: bool) -> Value {
        let output = if include_output {
            String::from_utf8_lossy(self.output.make_contiguous()).into_owned()
        } else {
            String::new()
        };
        let elapsed_ms = self
            .elapsed_ms
            .or_else(|| self.started.map(|t| t.elapsed().as_millis()));
        let mut view = json!({"id":self.id, "status":self.status, "workdir":self.folder.path,
               "call_id":self.proposal.call_id, "turn_id":self.proposal.turn_id,
               "folder_revision":self.folder_revision, "check":self.proposal.check,
               "started_at_ms":self.started_at_ms, "ended_at_ms":self.ended_at_ms,
               "stop_requested":self.cancel.load(Ordering::Acquire),
               "elapsed_ms":elapsed_ms, "automatic": self.automatic, "full":self.full, "policy_reason":self.policy_reason,
               "exit_code":self.exit_code, "background":self.proposal.background,
               "output":output, "truncated":self.omitted_bytes > 0, "omitted_bytes":self.omitted_bytes});
        if self.offline {
            view["network"] = json!("off for this message");
            if self.exit_code.is_some_and(|code| code != 0) {
                view["network"] = json!(
                    "off for this message. If that is why the command failed and the request needs \
                     it, submit it again with network true. The user then reviews it."
                );
            }
        }
        if self.proposal.check {
            view["evidence"] = self
                .evidence
                .view(self.started.is_some(), self.revoked.load(Ordering::Acquire));
        }
        view
    }

    fn refresh(job: &SharedJob, terminal_only: bool) {
        let (mut evidence, root, folder, revoked) = {
            let j = job.lock().unwrap();
            if !j.proposal.check || j.started.is_none() || terminal_only && j.active() {
                return;
            }
            (
                j.evidence.clone(),
                j.root.clone(),
                j.folder.clone(),
                j.revoked.clone(),
            )
        };
        // Never block a Stop request or output draining on file I/O.
        evidence.refresh(&root, &folder, &revoked, true);
        job.lock().unwrap().evidence.merge(evidence);
    }

    fn finish(&mut self, status: &'static str) {
        self.status = status;
        self.worker_active = false;
        self.ended_at_ms = Some(now_ms());
        self.elapsed_ms = self.started.map(|t| t.elapsed().as_millis());
    }

    fn revoke(&mut self) {
        self.revoked.store(true, Ordering::Release);
        if self.started.is_none() {
            self.stop();
        }
    }

    fn stop(&mut self) {
        if matches!(self.status, "pending" | "running") {
            self.cancel.store(true, Ordering::Release);
            if self.status == "pending" {
                self.finish("cancelled");
            }
        }
    }
}

type SharedJob = Arc<Mutex<Job>>;

pub struct CommandProfile<'a> {
    pub path: PathBuf,
    pub provider: &'a str,
    pub api_key: Option<&'a str>,
}

// Created only by a trusted composer gesture. Save no message text or grant
// in the transcript. A matching POST can consume this entry exactly once.
struct Submission {
    id: String,
    binding: String,
    epoch: String,
    digest: [u8; 32],
    sources: Vec<String>,
    inspection: Option<Inspection>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Inspection {
    intent: String,
    targets: Vec<Target>,
    approved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    review_token: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Target {
    path: String,
    kind: String,
}

impl Target {
    fn root() -> Self {
        Self {
            path: String::new(),
            kind: "tree".into(),
        }
    }

    fn valid(&self) -> bool {
        matches!(self.kind.as_str(), "file" | "tree")
            && visible(&self.path, false)
            && !self.path.contains('\\')
            && !(self.path.as_bytes()[0].is_ascii_alphabetic()
                && self.path.as_bytes().get(1) == Some(&b':'))
            && self
                .path
                .split('/')
                .all(|part| !matches!(part, "" | "." | ".."))
    }
}

impl Inspection {
    // The card signs this scope with the message. An empty selection never
    // means the whole folder. Only a single explicit root can mean that.
    // In Ask, an ordinary message starts without access: see `Commands::read`.
    fn for_turn(message: &Value, scope: &Binding, may_read: bool) -> Result<Option<Self>, String> {
        let Some(value) = message.get("desktop_inspection") else {
            return Ok(scope.linked.then(|| Self {
                intent: "ordinary".into(),
                targets: vec![Target::root()],
                approved: may_read,
                review_token: None,
            }));
        };
        let invalid = "Review the Code selection in the linked folder.";
        let selection: Self = serde_json::from_value(value.clone()).map_err(|_| invalid)?;
        let root =
            matches!(selection.targets.as_slice(), [t] if t.path.is_empty() && t.kind == "tree");
        if !scope.linked
            || !selection.approved
            || selection.review_token.as_ref().is_some_and(|token| {
                selection.intent != "review"
                    || token.len() != 32
                    || !token.bytes().all(|b| b.is_ascii_hexdigit())
                    || selection.targets.iter().any(|target| target.kind != "file")
            })
            || !matches!(
                selection.intent.as_str(),
                "inspect" | "review" | "plan" | "edit" | "edit_only"
            )
            || (!root
                && (matches!(selection.intent.as_str(), "edit" | "edit_only")
                    || selection.targets.is_empty()
                    || !selection.targets.iter().all(Target::valid)))
        {
            return Err(invalid.into());
        }
        Ok(Some(selection))
    }
}

struct Turn {
    sources: Vec<String>,
    inspection: Option<Inspection>,
    epoch: String,
    /// The model waiting for the user to let it read the linked folder.
    reader: Option<String>,
    refused: bool,
}

fn message_digest(message: &Value) -> Result<[u8; 32], String> {
    let encoded = serde_json::to_vec(message).map_err(|e| e.to_string())?;
    Ok(Sha256::digest(encoded).into())
}

#[derive(Default)]
struct Session {
    closed: bool,
    closing: Arc<AtomicBool>, // the same, for a thread that holds no lock
    base: Option<Folder>,
    root: Option<Folder>,
    // The global root owns Square storage. Per-chat folders own command
    // locations only. Command mode belongs to the desktop profile.
    bindings: HashMap<String, Binding>,
    deleted: HashSet<String>,
    permissions: Permissions,
    mode_epoch: String,
    selections: HashMap<String, Selection>,
    // By revision, the folders each conversation has left in this session. They authorize nothing by themselves: the user
    // can still save there a text typed before (changes::left_ticket).
    left: HashMap<String, (String, Folder)>,
    pinned: HashMap<(String, String), String>,
    profile: PathBuf,
    path_env: String,
    epoch: String,
    recipient: Recipient,
    // These are ephemeral admission records, never read from saved conversations.
    gestures: HashSet<[u8; 16]>,
    change_cards: changes::Cards,
    git: git::State,
    pending: HashMap<String, Submission>,
    turns: HashMap<(String, String), Turn>,
    /// Conversations whose folder the user opened to reading in Ask, at the epoch of that choice.
    /// Any change of folder or permissions ends it, and it is never saved.
    readers: HashMap<String, String>,
    // Restrictions outlive revocation of a grant. A delayed proposal must
    // never turn a read-only turn into a manual command approval.
    no_commands: HashSet<(String, String)>,
    paused: HashSet<(String, String)>,
    stopped: HashSet<(String, String)>,
    helper: PathBuf,
    ready: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    python: PathBuf,
    jobs: Vec<SharedJob>,
    last_check_refresh: HashMap<String, Instant>,
    workers: Vec<std::thread::JoinHandle<()>>,
}

enum Execution {
    Host(String),
    /// The same shell for a message that rules out the network, which it then cannot reach.
    Offline(String, PathBuf),
    Restricted(automatic::Plan),
}

fn new_epoch() -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(u128::from_be_bytes(bytes).to_string())
}

impl Session {
    fn check_access(&self, key: &(String, String), scope: &Binding, epoch: &str) -> bool {
        scope.linked
            && !scope.disconnected
            && self.pinned.get(key) == Some(&scope.id)
            && self.turns.get(key).filter(|t| t.epoch == epoch)
                .and_then(|t| t.inspection.as_ref()).is_some_and(|i| {
                    i.approved && matches!(i.intent.as_str(), "ordinary" | "edit")
                        && matches!(i.targets.as_slice(), [t] if t.path.is_empty() && t.kind == "tree")
                })
    }

    fn clear_turns(&mut self) {
        self.gestures.clear();
        self.pending.clear();
        self.turns.clear();
    }

    fn permissions_for(&self, scope: &Binding) -> &Permissions {
        if scope.can_elevate {
            &self.permissions
        } else {
            &Permissions::Ask
        }
    }

    fn login_changed(permissions: &Permissions) -> bool {
        matches!(permissions, Permissions::Auto(home, login, _) if login != &Login::current(&home.path))
    }

    fn plan(
        &self,
        chat: &str,
        proposal: &Proposal,
        folder: &Folder,
        binding: &Binding,
    ) -> Result<Execution, String> {
        let root = &binding.root;
        let permissions = self.permissions_for(binding);
        if proposal.against_offline() {
            let ask = "The network is off for this message. This command asks to use it.";
            return Err(match &proposal.review_reason {
                Some(other) => format!("{ask} {other}"),
                None => ask.into(),
            });
        }
        let scope = match permissions {
            Permissions::Ask => {
                return Err(
                    "This request arrived in Ask mode. Mode changes apply to new messages.".into(),
                )
            }
            Permissions::Auto(home, login, _) => Some((home, *login)),
            Permissions::Full => None,
        };
        if !proposal.eligible || proposal.review_reason.is_some() {
            return Err(proposal.review_reason.clone().unwrap_or_else(|| {
                "This reply was resumed, or its message sets a limit. Review the command before running it.".into()
            }));
        }
        let turn = self
            .turns
            .get(&(chat.to_string(), proposal.turn_id.clone()))
            .filter(|t| t.epoch == self.epoch(binding))
            .ok_or("Square cannot link this command to a message you just sent. Review it before running it.")?;
        if proposal.workspace != root.path {
            return Err("The request belongs to a different workspace.".into());
        }
        root.open()?;
        // Full access is a separate, explicit grant for newly submitted turns.
        // Never retry a failed restricted operation with host permissions.
        let Some((home, login)) = scope else {
            return Ok(if proposal.offline_only {
                Execution::Offline(self.path_env.clone(), self.helper.clone())
            } else {
                Execution::Host(self.path_env.clone())
            });
        };
        let access = ReadAccess::new(root, home, &self.profile)?;
        let verified = self.ready.as_ref().is_some_and(|probe| probe());
        let plan = automatic::plan(
            &proposal.command,
            &access,
            &folder.path,
            if verified {
                &self.helper
            } else {
                Path::new("")
            },
            &self.python,
            &self.path_env,
            &turn.sources,
            login,
        )?;
        if proposal.offline_only && !matches!(plan, automatic::Plan::Inspect(_)) {
            return Err(
                "This message restricts network access. Only offline inspections are automatic."
                    .into(),
            );
        }
        if matches!(plan, automatic::Plan::Github(_)) && Self::login_changed(permissions) {
            return Err("Your GitHub CLI configuration changed. Review this command or renew Auto for future requests.".into());
        }
        Ok(Execution::Restricted(plan))
    }
}

#[derive(Default, Clone)]
pub struct Commands {
    inner: Arc<Mutex<Session>>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl Commands {
    pub fn new(
        workspace: &Path,
        profile: CommandProfile<'_>,
        path_env: String,
        helper: PathBuf,
        python: PathBuf,
        ready: impl Fn() -> bool + Send + Sync + 'static,
        notify: impl Fn() + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let base = Folder::resolve(workspace)?;
        let recipient = Recipient::new(profile.provider, profile.api_key);
        let session = Session {
            permissions: Permissions::restore(&profile.path),
            mode_epoch: new_epoch()?,
            profile: profile.path,
            recipient,
            path_env,
            base: Some(base.clone()),
            root: Some(base),
            ready: Some(Arc::new(ready)),
            helper,
            python,
            epoch: new_epoch()?,
            ..Default::default()
        };
        Ok(Self {
            inner: Arc::new(Mutex::new(session)),
            notify: Some(Arc::new(notify)),
        })
    }

    fn changed(&self) {
        if let Some(f) = &self.notify {
            f();
        }
    }

    fn workspace(&self, path: &Path) -> Result<(), String> {
        let root = Folder::resolve(path)?;
        let mut session = self.inner.lock().unwrap();
        let base = session.base.as_ref().ok_or("No desktop workspace.")?;
        base.open()?;
        if session.closed || !root.path.starts_with(&base.path) {
            return Err("Choose a folder within the launch workspace.".into());
        }
        if session.jobs.iter().any(|j| j.lock().unwrap().active()) {
            return Err("Stop desktop commands or wait for them before changing folders.".into());
        }
        session.epoch = new_epoch()?;
        session.bindings.clear();
        // Pins reference the discarded session IDs. A returning turn must
        // still match its durable folder revision and has no fresh grant.
        session.pinned.clear();
        session.deleted.clear();
        session.selections.clear();
        session.left.clear();
        session.clear_turns();
        session.jobs.clear();
        session.last_check_refresh.clear();
        session.root = Some(root);
        drop(session);
        self.changed();
        Ok(())
    }

    pub fn mode(
        &self,
        chat: &str,
        mode: Mode,
        workspace: &Path,
        epoch: &str,
        allow_edits: bool,
    ) -> Result<(), String> {
        let mut s = self.inner.lock().unwrap();
        let scope = s.context(chat)?;
        let root = &scope.root;
        if s.epoch(&scope) != epoch || root.path != workspace {
            return Err(
                "The folder or desktop permissions changed. Check the current setting.".into(),
            );
        }
        if mode != Mode::Ask && !scope.can_elevate {
            return Err(
                "Connect a provider with a key and choose an eligible folder first.".into(),
            );
        }
        s.mode_epoch = new_epoch()?;
        // Never carry an automatic grant across a mode change, in any
        // conversation. Already launched processes keep running.
        s.permissions = Permissions::Ask;
        s.clear_turns();
        s.selections.clear();
        for job in &s.jobs {
            job.lock().unwrap().revoke();
        }
        let result = Permissions::change(&s.profile, mode, allow_edits)
            .map(|permissions| s.permissions = permissions)
            // Ask forgets every saved permission. The programs of a repository are one.
            .and_then(|_| match mode {
                Mode::Ask => git::forget(&s.profile),
                _ => Ok(()),
            });
        drop(s);
        self.changed();
        result
    }

    pub fn running(&self) -> bool {
        let session = self.inner.lock().unwrap();
        session.jobs.iter().any(|job| job.lock().unwrap().active())
    }

    pub fn register(
        &self,
        chat: String,
        epoch: &str,
        gesture: [u8; 16],
        message: &Value,
    ) -> Result<String, String> {
        let mut s = self.inner.lock().unwrap();
        let scope = s.context(&chat)?;
        if scope.disconnected || s.epoch(&scope) != epoch || chat.is_empty() {
            return Err("No current desktop grant for this turn.".into());
        }
        // A replay of signed IPC must not mint another receipt. A new
        // physical gesture can submit the same text again.
        if !s.gestures.insert(gesture) {
            return Err("This composer gesture has already been used.".into());
        }
        let may_read = s.permissions_for(&scope).mode() != Mode::Ask
            || s.readers.get(&chat).is_some_and(|granted| granted == epoch);
        let (sources, inspection) = if let Some(answers) = message.get("answers") {
            // The server checks the exact open question. Never turn model-authored option
            // labels into clone sources. The folder access is the one that the user chose
            // for every message of this conversation, so the work the card paused can go on.
            let allowed =
                |key: &String| matches!(key.as_str(), "answers" | "model" | "reasoning_effort");
            if !answers.is_object()
                || !message
                    .as_object()
                    .is_some_and(|obj| obj.keys().all(allowed))
            {
                return Err("Send the answers on their own.".into());
            }
            (Vec::new(), Inspection::for_turn(message, &scope, may_read)?)
        } else {
            let text = message["content"].as_str().ok_or("Missing message.")?;
            (
                automatic::clone_sources(text),
                Inspection::for_turn(message, &scope, may_read)?,
            )
        };
        let id = new_epoch()?;
        s.pending.insert(
            chat,
            Submission {
                id: id.clone(),
                binding: scope.id,
                epoch: epoch.to_owned(),
                digest: message_digest(message)?,
                sources,
                inspection,
            },
        );
        Ok(id)
    }

    // Only the Python child can bind the server-generated turn identifier.
    // This happens before the message is appended and eligible for dispatch.
    fn admit(&self, req: Request) -> Result<Value, String> {
        let mut s = self.inner.lock().unwrap();
        let turn = req.turn.ok_or("Missing turn.")?;
        if s.closed
            || !turn
                .strip_prefix("assistant_")
                .is_some_and(|id| id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit()))
            || s.pending
                .get(&req.chat)
                .is_none_or(|pending| pending.id != req.id)
        {
            return Err("No matching desktop submission.".into());
        }
        let pending = s.pending.remove(&req.chat).unwrap();
        if pending.digest != message_digest(&req.submission.ok_or("Missing submission.")?)? {
            return Err("Desktop submission changed.".into());
        }
        let scope = s.context(&req.chat)?;
        let key = (req.chat, turn);
        if s.turns.contains_key(&key) || s.no_commands.contains(&key) {
            return Err("This desktop turn has already been admitted.".into());
        }
        let pinned = s.pinned.entry(key.clone()).or_insert(pending.binding);
        if scope.disconnected || *pinned != scope.id || s.epoch(&scope) != pending.epoch {
            return Err(
                "The active folder or permissions changed since this message was sent.".into(),
            );
        }
        if pending
            .inspection
            .as_ref()
            .is_some_and(|i| !matches!(i.intent.as_str(), "ordinary" | "edit"))
        {
            s.no_commands.insert(key.clone());
        }
        s.turns.insert(
            key,
            Turn {
                sources: pending.sources,
                inspection: pending.inspection,
                epoch: pending.epoch,
                reader: None,
                refused: false,
            },
        );
        Ok(json!({"id": req.id, "revision": scope.revision}))
    }

    pub fn list(&self, chat: &str) -> Result<Value, String> {
        self.refresh_checks(chat);
        let mut session = self.inner.lock().unwrap();
        let scope = session.context(chat)?;
        let permissions = session.permissions_for(&scope);
        let epoch = session.epoch(&scope);
        let jobs = session
            .jobs
            .iter()
            .rev()
            .filter_map(|job| {
                let mut j = job.lock().unwrap();
                if j.chat != chat {
                    return None;
                }
                let mut view = j.view(false);
                // These observations belong to the trusted local card only.
                // Never attach them to model results, review snapshots or polls.
                if (j.proposal.check || !j.tracked_changes.is_empty())
                    && j.epoch == epoch
                    && j.proposal.binding == scope.id
                    && !j.revoked.load(Ordering::Acquire)
                    && session.check_access(
                        &(j.chat.clone(), j.proposal.turn_id.clone()),
                        &scope,
                        &epoch,
                    )
                {
                    view["current_turn"] = json!(true);
                    view["tracked_changes"] = json!(j.tracked_changes);
                }
                view["command"] = json!(j.proposal.command);
                view["reason"] = json!(j.proposal.reason);
                view["model"] = json!(j.model);
                view["ask_first"] = json!(j.ask_first);
                if j.is_clone && j.status == "finished" {
                    view["cloned"] = json!(true);
                }
                view["chat"] = json!(j.chat);
                // The chat title is presentation only. The stable ID controls access.
                if visible(&j.proposal.title, false) {
                    view["title"] = json!(j.proposal.title);
                }
                Some(view)
            })
            .collect::<Vec<_>>();
        let reading = session.turns.iter().find_map(|(key, turn)| {
            let model = turn.reader.as_ref()?;
            (key.0 == chat && turn.epoch == epoch && !session.stopped.contains(key))
                .then(|| json!({"turn": key.1, "model": model}))
        });
        Ok(
            json!({"workspace": scope.root.path, "storage": session.root.as_ref().map(|r| &r.path),
               "reading":reading,
               "linked":scope.linked, "disconnected":scope.disconnected, "revision":scope.revision,
               "branch":scope.branch(), "can_elevate": scope.can_elevate,
               "mode":permissions.mode(), "provider":session.recipient.provider,
               "inactive_choice":permissions.mode() == Mode::Ask
                   && Permissions::has_record(&session.profile),
               "allow_edits":permissions.edits(),
               "change_version":session.change_cards.version(&scope, chat),
               "login_changed": Session::login_changed(permissions), "epoch":epoch, "jobs":jobs}),
        )
    }

    /// In Ask, the first read of a linked folder waits for the user, once for this message or
    /// once for the conversation. The runtime asks and polls here. Only the card can answer.
    fn read(&self, req: Request) -> Result<Value, String> {
        let mut s = self.inner.lock().unwrap();
        let key = (req.chat, req.turn.ok_or("Missing turn.")?);
        let scope = s.context(&key.0)?;
        let epoch = s.epoch(&scope);
        if s.closed || scope.disconnected || s.stopped.contains(&key) || s.paused.contains(&key) {
            return Err("This turn can no longer read the linked folder.".into());
        }
        let granted = s.readers.get(&key.0) == Some(&epoch);
        let turn = s
            .turns
            .get_mut(&key)
            .filter(|t| t.epoch == epoch)
            .ok_or("The linked folder or permissions changed.")?;
        let scope = turn
            .inspection
            .as_mut()
            .filter(|i| i.intent == "ordinary")
            .ok_or("This turn has its own Code selection.")?;
        scope.approved |= granted;
        let before = turn.reader.is_some();
        let status = if scope.approved {
            "allowed"
        } else if turn.refused {
            "denied"
        } else {
            "pending"
        };
        turn.reader = (status == "pending" && req.action == "read").then_some(req.model);
        let changed = before != turn.reader.is_some();
        drop(s);
        if changed {
            self.changed();
        }
        Ok(json!({"id":req.id, "status":status}))
    }

    pub fn decide_read(
        &self,
        chat: &str,
        epoch: &str,
        turn: String,
        allow: bool,
        remember: bool,
    ) -> Result<(), String> {
        let mut s = self.inner.lock().unwrap();
        let scope = s.context(chat)?;
        let current = !s.closed && !scope.disconnected && s.epoch(&scope) == epoch;
        let turn = s
            .turns
            .get_mut(&(chat.to_owned(), turn))
            .filter(|t| current && t.epoch == epoch && t.reader.is_some())
            .ok_or("The request changed or was already decided.")?;
        turn.reader = None;
        turn.refused = !allow;
        if let Some(scope) = turn.inspection.as_mut().filter(|_| allow) {
            scope.approved = true;
            if remember {
                s.readers.insert(chat.to_owned(), epoch.to_owned());
            }
        }
        drop(s);
        self.changed();
        Ok(())
    }

    pub fn output(&self, chat: &str, id: &str) -> Result<Value, String> {
        let job = self.get(id)?;
        if job.lock().unwrap().chat != chat {
            return Err("Return to the original conversation.".into());
        }
        Job::refresh(&job, false);
        let mut j = job.lock().unwrap();
        Ok(j.view(true))
    }

    fn get(&self, id: &str) -> Result<SharedJob, String> {
        self.inner
            .lock()
            .unwrap()
            .jobs
            .iter()
            .find(|job| job.lock().unwrap().id == id)
            .cloned()
            .ok_or_else(|| "No such command in this desktop session.".into())
    }

    pub fn check_chat(&self, id: &str, chat: &str) -> Result<(), String> {
        if self.get(id)?.lock().unwrap().chat != chat {
            return Err("This command belongs to another conversation.".into());
        }
        Ok(())
    }

    pub fn folder(&self, id: &str, selection: Option<&Path>) -> Result<PathBuf, String> {
        let job = self.get(id)?;
        let folder = selection.map(Folder::resolve).transpose()?;
        let mut j = job.lock().unwrap();
        if j.status != "pending" {
            return Err("This command is no longer waiting for approval.".into());
        }
        if let Some(folder) = folder {
            if j.folder != folder {
                // An approval may choose a different execution directory. It
                // cannot transfer source evidence to that other location.
                j.proposal.inputs.clear();
                j.proposal.observed_inputs.clear();
            }
            j.folder = folder;
        }
        Ok(j.folder.path.clone())
    }

    pub fn stop(&self, id: &str) -> Result<(), String> {
        self.get(id)?.lock().unwrap().stop();
        self.changed();
        Ok(())
    }

    pub fn decide(
        &self,
        id: &str,
        workdir: &Path,
        command: &str,
        approve: bool,
        path_env: String,
    ) -> Result<(), String> {
        let job = self.get(id)?;
        let mut session = self.inner.lock().unwrap();
        let chat = job.lock().unwrap().chat.clone();
        let scope = session.context(&chat)?;
        {
            let mut j = job.lock().unwrap();
            if session.closed
                || scope.disconnected
                || scope.id != j.proposal.binding
                || j.epoch != session.epoch(&scope)
                || j.revoked.load(Ordering::Acquire)
                || j.automatic
                || j.status != "pending"
                || j.folder.path != workdir
                || j.proposal.command != command
            {
                return Err("The request changed or was already decided.".into());
            }
            if !approve {
                j.finish("denied");
                drop(j);
                drop(session);
                self.changed();
                return Ok(());
            }
        }
        let execution = if job.lock().unwrap().offline {
            Execution::Offline(path_env, session.helper.clone())
        } else {
            Execution::Host(path_env)
        };
        self.launch(&mut session, &job, execution)?;
        drop(session);
        self.changed();
        Ok(())
    }

    fn launch(
        &self,
        session: &mut Session,
        job: &SharedJob,
        execution: Execution,
    ) -> Result<(), String> {
        let (script, folder, root, workdir, paths, observed, cancel, revoked) = {
            let mut j = job.lock().unwrap();
            if j.status != "pending" || session.closed {
                return Err("This request is no longer pending.".into());
            }
            let folder = match j.folder.open() {
                Ok(f) => f,
                Err(e) => {
                    j.finish("failed");
                    j.append(e.as_bytes());
                    return Ok(());
                }
            };
            j.status = "running";
            j.worker_active = true;
            (
                j.proposal.command.clone(),
                folder,
                j.root.clone(),
                j.folder.clone(),
                std::mem::take(&mut j.proposal.inputs),
                std::mem::take(&mut j.proposal.observed_inputs),
                j.cancel.clone(),
                j.revoked.clone(),
            )
        };
        let worker = job.clone();
        let notify = self.notify.clone();
        // The files this command changes, for To review. It never keeps the command from running.
        let mut photo = match execution {
            Execution::Restricted(_) => None,
            _ => snapshot::Photo::new(self, session, job),
        };
        session.workers.retain(|w| !w.is_finished());
        let launch = std::thread::Builder::new()
            .name("desktop-command".into())
            .spawn(move || {
                // Never hash a source file while holding the session lock.
                // A pause/stop or grant change can still prevent dispatch.
                let interrupted =
                    || cancel.load(Ordering::Acquire) || revoked.load(Ordering::Acquire);
                if let Some(photo) = &mut photo {
                    photo.before(&cancel);
                }
                let activity = Activity::capture(&root, observed, interrupted);
                let mut evidence = if paths.is_empty() {
                    Evidence::default()
                } else {
                    Evidence::capture(&root, &paths, interrupted)
                };
                let ready = {
                    let mut j = worker.lock().unwrap();
                    if cancel.load(Ordering::Acquire) || revoked.load(Ordering::Acquire) {
                        Err("Command cancelled.".to_owned())
                    } else {
                        root.open().and_then(|_| workdir.open()).map(|_| {
                            j.started = Some(Instant::now());
                            j.started_at_ms = Some(now_ms());
                            j.evidence = evidence.clone();
                        })
                    }
                };
                let emit = |_: &str, data: &[u8]| worker.lock().unwrap().append(data);
                let started = ready.is_ok();
                let result = ready.and_then(|_| match execution {
                    Execution::Host(path) => {
                        host_process::run(&script, &folder, &path, None, &cancel, emit)
                    }
                    Execution::Offline(path, helper) => {
                        host_process::run(&script, &folder, &path, Some(&helper), &cancel, emit)
                    }
                    Execution::Restricted(plan) => plan.run(folder, &cancel, emit),
                });
                let ended = Instant::now();
                let ended_at_ms = now_ms();
                evidence.refresh(&root, &workdir, &revoked, false);
                // Freeze the interval here. Later polling can invalidate a
                // check but cannot attribute later edits to this command.
                let tracked = if !started {
                    Vec::new()
                } else if paths.is_empty() {
                    activity.finish(&root, &workdir, &revoked)
                } else {
                    evidence.changed_paths()
                };
                let rest = photo.as_mut().is_some_and(|photo| photo.after(started));
                let mut j = worker.lock().unwrap();
                j.tracked_changes = tracked;
                j.evidence.merge(evidence);
                match result {
                    Ok(code) => {
                        j.exit_code = Some(code);
                        j.finish(if code == 0 { "finished" } else { "failed" });
                    }
                    Err(message)
                        if cancel.load(Ordering::Acquire)
                            && matches!(
                                message.as_str(),
                                "Command cancelled." | "Clone cancelled."
                            ) =>
                    {
                        j.finish("cancelled");
                    }
                    Err(message) => {
                        j.finish("failed");
                        j.append(message.as_bytes());
                    }
                }
                j.ended_at_ms = Some(ended_at_ms);
                j.elapsed_ms = j.started.map(|t| ended.duration_since(t).as_millis());
                drop(j);
                if let Some(f) = notify {
                    f();
                }
                if let Some(photo) = photo.filter(|_| rest) {
                    photo.rest();
                }
            });
        match launch {
            Ok(worker) => session.workers.push(worker),
            Err(e) => {
                let mut j = job.lock().unwrap();
                j.finish("failed");
                j.append(e.to_string().as_bytes());
            }
        }
        Ok(())
    }

    // Keep historical metadata checks at the idle card refresh cadence,
    // even while another job is streaming. Explicit queries are immediate.
    fn refresh_checks(&self, chat: &str) {
        let mut s = self.inner.lock().unwrap();
        let busy = s.jobs.iter().any(|job| {
            let j = job.lock().unwrap();
            j.chat == chat && j.worker_active
        });
        if busy
            && s.last_check_refresh
                .get(chat)
                .is_some_and(|t| t.elapsed() < Duration::from_secs(10))
        {
            return;
        }
        s.last_check_refresh.insert(chat.to_owned(), Instant::now());
        let jobs = s.jobs.clone();
        drop(s);
        for job in jobs {
            if job.lock().unwrap().chat == chat {
                Job::refresh(&job, true);
            }
        }
    }

    fn checks(&self, req: Request) -> Result<Value, String> {
        let turn = req.turn.ok_or("Missing source turn.")?;
        let mut s = self.inner.lock().unwrap();
        let scope = s.context(&req.chat)?;
        let epoch = s.epoch(&scope);
        if !s.check_access(&(req.chat.clone(), turn.clone()), &scope, &epoch) {
            return Err("The original check grant is no longer available.".into());
        }
        let candidates = s.jobs.clone();
        drop(s);
        let mut jobs = Vec::new();
        for job in candidates {
            let j = job.lock().unwrap();
            if j.proposal.check
                && j.chat == req.chat
                && j.model == req.model
                && j.proposal.turn_id == turn
                && j.proposal.binding == scope.id
                && j.epoch == epoch
                && !j.revoked.load(Ordering::Acquire)
            {
                drop(j);
                Job::refresh(&job, false);
                let mut j = job.lock().unwrap();
                let mut view = j.view(false);
                let object = view.as_object_mut().unwrap();
                object.remove("workdir");
                object.remove("output");
                view["command"] = json!(j.proposal.command);
                view["reason"] = json!(j.proposal.reason);
                jobs.push(view);
            }
        }
        let mut s = self.inner.lock().unwrap();
        let current = s.context(&req.chat)?;
        if current.disconnected || s.epoch(&current) != epoch {
            return Err("The linked folder or permissions changed.".into());
        }
        Ok(json!({"id": req.id, "jobs": jobs}))
    }

    fn control_turn(&self, req: Request) -> Result<Value, String> {
        let key = (req.chat, req.turn.ok_or("Missing turn.")?);
        let mut s = self.inner.lock().unwrap();
        if s.closed || key.0.is_empty() || key.1.is_empty() {
            return Err("Missing conversation or turn.".into());
        }
        let stopping = req.action == "stop_turn";
        if stopping {
            s.stopped.insert(key.clone());
            s.paused.remove(&key);
        } else if s.stopped.contains(&key) {
            return Err("This turn was stopped.".into());
        } else if req.action == "resume_turn" {
            s.paused.remove(&key);
            return Ok(json!({"id":req.id, "jobs":[]}));
        } else {
            s.paused.insert(key.clone());
        }
        // The question leaves with the turn. An answer could no longer reach it.
        if let Some(turn) = s.turns.get_mut(&key) {
            turn.reader = None;
        }
        let mut jobs = Vec::new();
        for job in &s.jobs {
            let mut j = job.lock().unwrap();
            if j.chat != key.0 || j.proposal.turn_id != key.1 || !j.active() || j.released {
                continue;
            }
            if stopping || j.started.is_none() {
                j.stop();
            }
            jobs.push(json!({"id":j.id, "status":j.status,
                             "stop_requested":j.cancel.load(Ordering::Acquire)}));
        }
        drop(s);
        self.changed();
        Ok(json!({"id":req.id, "jobs":jobs}))
    }

    fn handle(&self, req: Request) -> Result<Value, String> {
        if req.action == "turn_jobs" {
            // Pause and Stop need progress even after an authority change.
            // Never disclose command text, outputs or source paths here.
            let turn = req.turn.ok_or("Missing source turn.")?;
            let mut jobs = Vec::new();
            for job in &self.inner.lock().unwrap().jobs {
                let j = job.lock().unwrap();
                if j.chat == req.chat && j.model == req.model && j.proposal.turn_id == turn {
                    jobs.push(json!({"id":j.id, "status":j.status,
                                     "exit_code":j.exit_code, "released":j.released,
                                     "stop_requested":j.cancel.load(Ordering::Acquire)}));
                }
            }
            return Ok(json!({"id":req.id, "jobs":jobs}));
        }
        if matches!(
            req.action.as_str(),
            "pause_turn" | "resume_turn" | "stop_turn"
        ) {
            return self.control_turn(req);
        }
        if req.action == "checks" {
            return self.checks(req);
        }
        if matches!(
            req.action.as_str(),
            "change_scope" | "change_event" | "change_card" | "change_trash" | "change_left"
        ) {
            return self.change_request(req);
        }
        if matches!(req.action.as_str(), "git_read" | "git_act" | "git_poll") {
            return self.git_request(req);
        }
        if req.action == "admit" {
            return self.admit(req);
        }
        if matches!(req.action.as_str(), "read" | "read_cancel") {
            return self.read(req);
        }
        if req.action == "binding" {
            let mut s = self.inner.lock().unwrap();
            let turn = req.turn.ok_or("Missing turn.")?;
            let scope = s.pin(&req.chat, turn.clone())?;
            let inspection = s
                .turns
                .get(&(req.chat, turn))
                .filter(|t| scope.linked && t.epoch == s.epoch(&scope))
                .and_then(|t| t.inspection.as_ref());
            return Ok(
                json!({"id": req.id, "binding": scope.id, "revision": scope.revision,
                       "identity":scope.root.identity, "folder":scope.root.key()?, "inspection":inspection,
                       "linked": scope.linked, "root": scope.root.path}),
            );
        }
        if req.action == "forget" {
            let mut s = self.inner.lock().unwrap();
            s.forget(&req.chat)?;
            // The runtime then erases the journals of this conversation (square_changes.py).
            return Ok(json!({"id": req.id, "storage": s.root.as_ref().map(|r| &r.path), "profile": s.profile}));
        }
        if req.action == "busy" {
            let session = self.inner.lock().unwrap();
            let busy = session.jobs.iter().any(|job| {
                let j = job.lock().unwrap();
                j.chat == req.chat && j.active()
            });
            return Ok(json!({"id": req.id, "busy": busy}));
        }
        if req.action == "workspace" {
            self.workspace(&req.workspace.ok_or("Missing workspace.")?)?;
            return Ok(json!({"id":req.id}));
        }
        if req.action == "propose" {
            let mut p = req.proposal.ok_or("Missing command.")?;
            if !visible(&p.command, true)
                || !visible(&p.reason, false)
                || !visible(&req.model, false)
                || !visible(&req.chat, false)
                || req.id.len() != 32
                || !req.id.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(
                    "Use a visible command, a single-line reason and a valid request ID.".into(),
                );
            }
            let mut session = self.inner.lock().unwrap();
            let key = (req.chat.clone(), p.turn_id.clone());
            if session.closed
                || session.jobs.iter().any(|j| {
                    let j = j.lock().unwrap();
                    j.id == req.id
                        || (!p.call_id.is_empty()
                            && j.chat == req.chat
                            && j.proposal.turn_id == p.turn_id
                            && j.proposal.call_id == p.call_id)
                })
            {
                return Ok(json!({"id": req.id, "status": "unknown",
                    "message": "Closed session or duplicate command request. Check the original job before retrying."}));
            }
            if session.stopped.contains(&key) || session.paused.contains(&key) {
                return Err("This turn is paused or stopped. Nothing was run.".into());
            }
            let scope = session.pin(&req.chat, p.turn_id.clone())?;
            if session
                .no_commands
                .contains(&(req.chat.clone(), p.turn_id.clone()))
            {
                return Err(
                    "Commands are off for this Code request. Send a new message to run commands."
                        .into(),
                );
            }
            if p.binding != scope.id || p.workspace != scope.root.path {
                return Err("The linked folder changed. Send a new message.".into());
            }
            let folder = Folder::resolve(&p.workdir)?;
            let epoch = session.epoch(&scope);
            if p.check {
                if !session.check_access(&key, &scope, &epoch) {
                    return Err("No active linked-folder permission for this check.".into());
                }
                if !folder.path.starts_with(&scope.root.path) {
                    p.inputs.clear();
                }
            } else if !p.inputs.is_empty() {
                return Err("Only a scoped check can include source inputs.".into());
            }
            let decision = session.plan(&req.chat, &p, &folder, &scope);
            let ask_first =
                matches!(session.permissions_for(&scope), Permissions::Ask) && !p.against_offline();
            let (plan, policy_reason) = match decision {
                Ok(execution) => {
                    let why = match &execution {
                        Execution::Host(_) => {
                            "Desktop-wide Full access. Runs with your account's permissions."
                        }
                        Execution::Offline(..) => {
                            "Full access. The network is off for this message."
                        }
                        Execution::Restricted(plan) => plan.scope_note(),
                    };
                    (Some(execution), why.to_owned())
                }
                Err(reason) => (None, reason),
            };
            if p.check
                || !p.eligible
                || p.review_reason.is_some()
                || matches!(&plan, Some(Execution::Restricted(_)))
                || !folder.path.starts_with(&scope.root.path)
                || !session.check_access(&key, &scope, &epoch)
            {
                p.observed_inputs.clear();
            }
            // An approval does not lift the user's ban, unless the card said so.
            let offline = p.offline_only
                && !p.needs_network
                && !matches!(&plan, Some(Execution::Restricted(_)));
            let job = Arc::new(Mutex::new(Job {
                id: req.id,
                chat: req.chat,
                model: req.model,
                proposal: p,
                folder,
                root: scope.root,
                folder_revision: scope.revision,
                epoch,
                cancel: Arc::new(AtomicBool::new(false)),
                revoked: Arc::new(AtomicBool::new(false)),
                released: false,
                status: "pending",
                output: VecDeque::new(),
                omitted_bytes: 0,
                evidence: Evidence::default(),
                tracked_changes: Vec::new(),
                exit_code: None,
                automatic: plan.is_some(),
                is_clone: matches!(
                    &plan,
                    Some(Execution::Restricted(automatic::Plan::Clone { .. }))
                ),
                full: matches!(&plan, Some(Execution::Host(_) | Execution::Offline(..))),
                offline,
                policy_reason,
                ask_first,
                worker_active: false,
                started: None,
                started_at_ms: None,
                ended_at_ms: None,
                elapsed_ms: None,
            }));
            session.jobs.push(job.clone());
            if let Some(plan) = plan {
                self.launch(&mut session, &job, plan)?;
            }
            let view = job.lock().unwrap().view(true);
            drop(session);
            self.changed();
            return Ok(view);
        }
        let unknown = || json!({"id":req.id, "status":"unknown"});
        let job = match self.get(&req.id) {
            Ok(job) => job,
            Err(_) if matches!(req.action.as_str(), "poll" | "status") => return Ok(unknown()),
            Err(e) => return Err(e),
        };
        let checking = {
            let j = job.lock().unwrap();
            if j.chat != req.chat || j.model != req.model {
                return Err("This job belongs to another conversation or model.".into());
            }
            j.proposal.check
        };
        if checking || req.action == "release" {
            let mut s = self.inner.lock().unwrap();
            let scope = s.context(&req.chat)?;
            let epoch = s.epoch(&scope);
            let key = (req.chat.clone(), req.turn.clone().unwrap_or_default());
            let mut j = job.lock().unwrap();
            if j.epoch != epoch
                || (checking && !s.check_access(&key, &scope, &epoch))
                || j.revoked.load(Ordering::Acquire)
            {
                return Ok(unknown());
            }
            if req.action == "release" {
                // Linearize the handoff against Pause and Stop under the
                // same session → job lock order as control_turn. A process
                // that already ended has a receipt and needs no handoff.
                if !j.proposal.background || key.1 != j.proposal.turn_id {
                    return Err("This is not a background job of this turn.".into());
                }
                if !j.active() {
                    return Ok(j.view(true));
                }
                if s.paused.contains(&key)
                    || s.stopped.contains(&key)
                    || j.started.is_none()
                    || j.cancel.load(Ordering::Acquire)
                {
                    return Err("This job cannot continue in the background.".into());
                }
                j.released = true;
                return Ok(j.view(false));
            }
        }
        if checking && matches!(req.action.as_str(), "status" | "poll") {
            Job::refresh(&job, req.action == "poll");
        }
        let mut j = job.lock().unwrap();
        match req.action.as_str() {
            "cancel" => j.stop(),
            "status" | "poll" => (),
            _ => return Err("Unknown desktop operation.".into()),
        }
        let include = req.action == "status" || !matches!(j.status, "pending" | "running");
        if j.proposal.check && j.revoked.load(Ordering::Acquire) {
            return Ok(unknown());
        }
        let view = j.view(include);
        drop(j);
        if req.action == "cancel" {
            self.changed();
        }
        Ok(view)
    }

    /// The caller passes a socket endpoint as stdin exclusively to its isolated Python child.
    /// No socket path, listener, browser token or inherited environment switch grants approval.
    pub fn connect(&self) -> std::io::Result<UnixStream> {
        let (native, child) = UnixStream::pair()?;
        let session = self.clone();
        std::thread::Builder::new()
            .name("command-requests".into())
            .spawn(move || {
                let mut stream = BufReader::new(native);
                let mut line = String::new();
                loop {
                    line.clear();
                    if !matches!(stream.read_line(&mut line), Ok(n) if n > 0) {
                        break;
                    }
                    let result = serde_json::from_str::<Request>(&line)
                        .map_err(|_| "Invalid desktop request.".to_string())
                        .and_then(|req| session.handle(req))
                        .unwrap_or_else(|error| json!({"error":error}));
                    if writeln!(stream.get_mut(), "{result}").is_err() {
                        break;
                    }
                }
                session.shutdown();
            })?;
        Ok(child)
    }

    pub fn shutdown(&self) {
        let mut session = self.inner.lock().unwrap();
        session.closed = true;
        session.closing.store(true, Ordering::Release);
        session.clear_turns();
        session.git.stop();
        for job in session.jobs.drain(..) {
            let mut j = job.lock().unwrap();
            j.revoke();
            j.stop();
        }
        let workers = std::mem::take(&mut session.workers);
        drop(session);
        for worker in workers {
            let _ = worker.join();
        }
    }
}
