// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! The isolated desktop Python child may propose work and observe its own jobs.
//! The private socket protocol deliberately has no way to approve a proposal.
mod permissions;
use crate::{automatic, github_reads::Login, host_process};
pub use permissions::Mode;
pub(crate) use permissions::ReadAccess;
use permissions::{Permissions, Recipient};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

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
    #[serde(default)]
    eligible: bool,
    #[serde(default)]
    review_reason: Option<String>,
    #[serde(default)]
    offline_only: bool,
    command: String,
    reason: String,
    workdir: PathBuf,
    background: bool,
    output_bytes: usize,
}

#[derive(Clone, PartialEq, Eq, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Folder {
    path: PathBuf,
    identity: (u64, u64),
    created: Option<std::time::SystemTime>,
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
        let info = path.metadata().map_err(|_| "Cannot inspect that folder.")?;
        if !info.is_dir() || !path.to_str().is_some_and(|s| visible(s, false)) {
            return Err("Choose a folder with a displayable path.".into());
        }
        Ok(Self {
            path,
            identity: (info.dev(), info.ino()),
            created: info.created().ok(),
        })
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
            || self.created != info.created().ok()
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
    folder: Folder,
    cancel: Arc<AtomicBool>,
    status: &'static str,
    output: VecDeque<u8>,
    truncated: bool,
    exit_code: Option<i32>,
    started: Option<Instant>,
    elapsed_ms: Option<u128>,
    automatic: bool,
    full: bool,
    policy_reason: String,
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
        self.truncated |= excess > 0;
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
        json!({"id":self.id, "status":self.status, "workdir":self.folder.path,
               "call_id":self.proposal.call_id, "turn_id":self.proposal.turn_id,
               "elapsed_ms":elapsed_ms, "automatic": self.automatic, "full":self.full, "policy_reason":self.policy_reason,
               "exit_code":self.exit_code, "background":self.proposal.background,
               "output":output, "truncated":self.truncated})
    }

    fn stop(&mut self) {
        if matches!(self.status, "pending" | "running") {
            self.cancel.store(true, Ordering::Release);
            self.status = "cancelled";
            self.elapsed_ms = self.started.map(|t| t.elapsed().as_millis());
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
    digest: [u8; 32],
    sources: Vec<String>,
}

fn message_digest(message: &Value) -> Result<[u8; 32], String> {
    let encoded = serde_json::to_vec(message).map_err(|e| e.to_string())?;
    Ok(Sha256::digest(encoded).into())
}

#[derive(Default)]
struct Session {
    closed: bool,
    base: Option<Folder>,
    root: Option<Folder>,
    permissions: Permissions,
    profile: PathBuf,
    path_env: String,
    epoch: String,
    recipient: Recipient,
    // These are ephemeral admission records, never read from saved conversations.
    gestures: HashSet<[u8; 16]>,
    pending: HashMap<String, Submission>,
    turns: HashMap<(String, String), Vec<String>>,
    helper: PathBuf,
    ready: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
    python: PathBuf,
    jobs: Vec<SharedJob>,
    workers: Vec<std::thread::JoinHandle<()>>,
}

enum Execution {
    Host(String),
    Restricted(automatic::Plan),
}

fn new_epoch() -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(u128::from_be_bytes(bytes).to_string())
}

impl Session {
    fn clear_turns(&mut self) {
        self.gestures.clear();
        self.pending.clear();
        self.turns.clear();
    }

    fn login_changed(&self) -> bool {
        matches!(&self.permissions, Permissions::Auto(home, login) if login != &Login::current(&home.path))
    }

    fn plan(&self, chat: &str, proposal: &Proposal, folder: &Folder) -> Result<Execution, String> {
        let scope = match &self.permissions {
            Permissions::Ask => {
                return Err(
                    "This request arrived in Ask mode. Mode changes apply to new messages.".into(),
                )
            }
            Permissions::Auto(home, login) => Some((home, *login)),
            Permissions::Full => None,
        };
        let root = self.root.as_ref().ok_or("Choose a workspace first.")?;
        if !proposal.eligible || proposal.review_reason.is_some() {
            return Err(proposal.review_reason.clone().unwrap_or_else(|| {
                "This turn has a limited scope or was resumed. Review the command before running it.".into()
            }));
        }
        let sources = self
            .turns
            .get(&(chat.to_string(), proposal.turn_id.clone()))
            .ok_or("This request has no active automatic permission from the desktop composer.")?;
        if proposal.workspace != root.path {
            return Err("The request belongs to a different workspace.".into());
        }
        root.open()?;
        // Full access is a separate, explicit grant for newly submitted turns.
        // Never retry a failed restricted operation with host permissions.
        let Some((home, login)) = scope else {
            if proposal.offline_only {
                return Err(
                    "This message restricts network access. Full access uses the host network."
                        .into(),
                );
            }
            return Ok(Execution::Host(self.path_env.clone()));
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
            sources,
            login,
        )?;
        if proposal.offline_only && !matches!(plan, automatic::Plan::Inspect(_)) {
            return Err(
                "This message restricts network access. Only offline inspections are automatic."
                    .into(),
            );
        }
        if matches!(plan, automatic::Plan::Github(_)) && self.login_changed() {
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
            permissions: Permissions::restore(&profile.path, &base, &recipient),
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
        session.permissions = Permissions::restore(&session.profile, &root, &session.recipient);
        session.clear_turns();
        session.jobs.clear();
        session.root = Some(root);
        drop(session);
        self.changed();
        Ok(())
    }

    pub fn mode(&self, mode: Mode, workspace: &Path, epoch: &str) -> Result<(), String> {
        let mut s = self.inner.lock().unwrap();
        let root = s.root.as_ref().ok_or("Choose a workspace first.")?;
        if s.closed || s.epoch != epoch || root.path != workspace {
            return Err("The workspace changed. Review the current folder.".into());
        }
        let next_epoch = new_epoch()?;
        let updated = Permissions::change(&s.profile, root, mode, &s.recipient);
        if updated.is_err() && s.permissions.mode() != Mode::Ask {
            // A failed change must not leave Full running behind the dialog.
            s.permissions = Permissions::default();
        }
        s.epoch = next_epoch;
        s.clear_turns();
        let result = updated.map(|permissions| s.permissions = permissions);
        drop(s);
        self.changed();
        result
    }

    pub fn register(
        &self,
        chat: String,
        epoch: &str,
        gesture: [u8; 16],
        message: &Value,
    ) -> Result<String, String> {
        let mut s = self.inner.lock().unwrap();
        if s.closed || s.permissions.mode() == Mode::Ask || s.epoch != epoch || chat.is_empty() {
            return Err("No current desktop grant for this turn.".into());
        }
        // A replay of signed IPC must not mint another receipt. A new
        // physical gesture can submit the same text again.
        if !s.gestures.insert(gesture) {
            return Err("This composer gesture has already been used.".into());
        }
        let text = message["content"].as_str().ok_or("Missing message.")?;
        let id = new_epoch()?;
        s.pending.insert(
            chat,
            Submission {
                id: id.clone(),
                digest: message_digest(message)?,
                sources: automatic::clone_sources(text),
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
        s.turns.insert((req.chat, turn), pending.sources);
        Ok(json!({"id": req.id}))
    }

    pub fn list(&self, chat: &str) -> Value {
        let session = self.inner.lock().unwrap();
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
                view["command"] = json!(j.proposal.command);
                view["reason"] = json!(j.proposal.reason);
                view["model"] = json!(j.model);
                view["chat"] = json!(j.chat);
                // The chat title is presentation only. The stable ID controls access.
                if visible(&j.proposal.title, false) {
                    view["title"] = json!(j.proposal.title);
                }
                Some(view)
            })
            .collect::<Vec<_>>();
        json!({"workspace": session.root.as_ref().map(|r| &r.path), "mode":session.permissions.mode(),
               "provider":session.recipient.provider, "login_changed": session.login_changed(),
               "epoch":session.epoch, "jobs":jobs})
    }

    pub fn output(&self, chat: &str, id: &str) -> Result<Value, String> {
        let job = self.get(id)?;
        let mut j = job.lock().unwrap();
        if j.chat != chat {
            return Err("Return to the original conversation.".into());
        }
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
        {
            let mut j = job.lock().unwrap();
            if session.closed
                || j.automatic
                || j.status != "pending"
                || j.folder.path != workdir
                || j.proposal.command != command
            {
                return Err("The request changed or was already decided.".into());
            }
            if !approve {
                j.status = "denied";
                drop(j);
                drop(session);
                self.changed();
                return Ok(());
            }
        }
        self.launch(&mut session, &job, Execution::Host(path_env))?;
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
        let (script, folder, cancel) = {
            let mut j = job.lock().unwrap();
            if j.status != "pending" || session.closed {
                return Err("This request is no longer pending.".into());
            }
            let folder = match j.folder.open() {
                Ok(f) => f,
                Err(e) if j.automatic => {
                    j.status = "failed";
                    j.append(e.as_bytes());
                    return Ok(());
                }
                Err(e) => return Err(e),
            };
            j.started = Some(Instant::now());
            j.status = "running";
            j.worker_active = true;
            (j.proposal.command.clone(), folder, j.cancel.clone())
        };
        let worker = job.clone();
        let notify = self.notify.clone();
        session.workers.retain(|w| !w.is_finished());
        let launch = std::thread::Builder::new()
            .name("desktop-command".into())
            .spawn(move || {
                let emit = |_: &str, data: &[u8]| worker.lock().unwrap().append(data);
                let result = match execution {
                    Execution::Host(path) => {
                        host_process::run(&script, &folder, &path, &cancel, emit)
                    }
                    Execution::Restricted(plan) => plan.run(folder, &cancel, emit),
                };
                let mut j = worker.lock().unwrap();
                j.worker_active = false;
                if j.status == "cancelled" {
                    return;
                }
                j.elapsed_ms = j.started.map(|t| t.elapsed().as_millis());
                match result {
                    Ok(code) => {
                        j.exit_code = Some(code);
                        j.status = if code == 0 { "finished" } else { "failed" };
                    }
                    Err(message) => {
                        j.status = "failed";
                        j.append(message.as_bytes());
                    }
                }
                drop(j);
                if let Some(f) = notify {
                    f();
                }
            });
        match launch {
            Ok(worker) => session.workers.push(worker),
            Err(e) => {
                let mut j = job.lock().unwrap();
                j.status = "failed";
                j.worker_active = false;
                j.append(e.to_string().as_bytes());
            }
        }
        Ok(())
    }

    fn handle(&self, req: Request) -> Result<Value, String> {
        if req.action == "admit" {
            return self.admit(req);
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
            let p = req.proposal.ok_or("Missing command.")?;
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
            let folder = Folder::resolve(&p.workdir)?;
            let mut session = self.inner.lock().unwrap();
            if session.closed || session.jobs.iter().any(|j| j.lock().unwrap().id == req.id) {
                return Err("Closed session or duplicate command request.".into());
            }
            let decision = session.plan(&req.chat, &p, &folder);
            let (plan, policy_reason) = match decision {
                Ok(execution) => {
                    let why = match &execution {
                        Execution::Host(_) => {
                            "Full access for this session. Runs with your account's permissions."
                        }
                        Execution::Restricted(plan) => plan.scope_note(),
                    };
                    (Some(execution), why.to_owned())
                }
                Err(reason) => (None, reason),
            };
            let job = Arc::new(Mutex::new(Job {
                id: req.id,
                chat: req.chat,
                model: req.model,
                proposal: p,
                folder,
                cancel: Arc::new(AtomicBool::new(false)),
                status: "pending",
                output: VecDeque::new(),
                truncated: false,
                exit_code: None,
                automatic: plan.is_some(),
                full: matches!(&plan, Some(Execution::Host(_))),
                policy_reason,
                worker_active: false,
                started: None,
                elapsed_ms: None,
            }));
            session.jobs.push(job.clone());
            if let Some(plan) = plan {
                self.launch(&mut session, &job, plan)?;
            }
            drop(session);
            self.changed();
            return Ok(job.lock().unwrap().view(true));
        }
        let job = self.get(&req.id)?;
        let mut j = job.lock().unwrap();
        if j.chat != req.chat || j.model != req.model {
            return Err("This job belongs to another conversation or model.".into());
        }
        match req.action.as_str() {
            "cancel" => {
                j.stop();
                self.changed();
            }
            "status" | "poll" => (),
            _ => return Err("Unknown desktop operation.".into()),
        }
        let include = req.action == "status" || !matches!(j.status, "pending" | "running");
        Ok(j.view(include))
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
        session.clear_turns();
        for job in session.jobs.drain(..) {
            job.lock().unwrap().stop();
        }
        let workers = std::mem::take(&mut session.workers);
        drop(session);
        for worker in workers {
            let _ = worker.join();
        }
    }
}
