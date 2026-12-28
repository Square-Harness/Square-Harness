// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! What a command changed in the linked folder, for To review: a photo before it, a comparison after it
//! (square_snapshot.py). It decides nothing about the command: one that fails, or that Square closes, only leaves the
//! changes without Undo. Restricted commands work on a private copy of the folder and have no photo.
use super::{Commands, Folder, Session, SharedJob};
use crate::host_process;
use serde_json::{json, Value};
use std::io::{Seek, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) struct Photo {
    commands: Commands,
    python: PathBuf,
    closing: Arc<AtomicBool>,
    chat: String,
    root: Folder,
    request: Value,
    taken: bool,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64
}

impl Photo {
    /// None: this conversation has no linked folder, so nothing to review.
    pub(super) fn new(
        commands: &Commands,
        session: &mut Session,
        job: &SharedJob,
    ) -> Option<Self> {
        let (chat, id, turn, label) = {
            let j = job.lock().unwrap();
            let p = &j.proposal;
            (
                j.chat.clone(),
                j.id.clone(),
                p.turn_id.clone(),
                p.reason.clone(),
            )
        };
        let scope = session.context(&chat).ok()?;
        if !scope.linked || scope.disconnected {
            return None;
        }
        let storage = &session.root.as_ref()?.path;
        Some(Self {
            request: json!({"profile":session.profile, "storage":storage, "chat":chat, "root":scope.root.path,
                "identity":scope.root.identity, "folder":scope.root.key().ok()?, "job":id,
                "turn":turn, "label":label, "since":now()}),
            commands: commands.clone(),
            python: session.python.clone(),
            closing: session.closing.clone(),
            chat,
            root: scope.root,
            taken: false,
        })
    }

    fn ask(&self, step: &str, stop: &AtomicBool) -> Option<Value> {
        let mut request = self.request.clone();
        request["step"] = json!(step);
        // Unlinked already: neither the names nor the label stay on the disk.
        let mut input = tempfile::tempfile().ok()?;
        input.write_all(request.to_string().as_bytes()).ok()?;
        input.rewind().ok()?;
        let mut command = Command::new(&self.python);
        command
            .args(["-I", "-B", "-X", "utf8", "-m", "square_snapshot"])
            .current_dir("/")
            .env_clear()
            .env("PATH", "/usr/bin:/bin");
        if let Some(folder) = std::env::var_os("TMPDIR") {
            command.env("TMPDIR", folder);
        }
        let output = Mutex::new(Vec::new());
        let code = host_process::run_input(command, Stdio::from(input), stop, |name, data| {
            if name == "stdout" {
                output.lock().unwrap().extend(data);
            }
        });
        (code == Ok(0))
            .then(|| serde_json::from_slice(&output.into_inner().unwrap()).ok())
            .flatten()
    }

    /// `cancel`: the user can stop the command here too.
    pub(super) fn before(&mut self, cancel: &AtomicBool) {
        self.taken = self.ask("before", cancel).is_some();
    }

    /// Compare. Whether `rest` has more to find, once the command is said to be over.
    pub(super) fn after(&mut self, started: bool) -> bool {
        if self.closing.load(Ordering::Acquire) {
            return false; // the photo stays, and the next start says what happened
        }
        // A change of permissions does not matter here: the folder is still the user's choice, and nothing leaves the
        // private journal. An unlinked folder is not read any more.
        let linked = {
            let mut session = self.commands.inner.lock().unwrap();
            session.context(&self.chat).is_ok_and(|scope| {
                scope.linked
                    && !scope.disconnected
                    && scope.root.path == self.root.path
                    && scope.root.identity == self.root.identity
            })
        };
        if !started || !linked {
            self.ask("drop", &self.closing);
            return false;
        }
        self.request["until"] = json!(now());
        self.request["failed"] = json!(!self.taken);
        let found = self.ask("after", &self.closing).unwrap_or_default();
        self.tell(&found);
        found["rest"] == true
    }

    pub(super) fn rest(&self) {
        let found = self.ask("rest", &self.closing).unwrap_or_default();
        if self.tell(&found) {
            self.commands.changed();
        }
    }

    fn tell(&self, found: &Value) -> bool {
        let changed = found["changed"] == true;
        if changed {
            let mut session = self.commands.inner.lock().unwrap();
            session.change_cards.touch(&self.chat);
        }
        changed
    }
}
