// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! The trusted card signs a decision. A loopback client can only redeem its
//! opaque ticket once, for the same chat and the same folder permission epoch.
use super::{new_epoch, visible, Binding, Commands, Folder, Request};
use crate::trash;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

struct Ticket {
    epoch: String,
    chat: String,
    request: Value,
    left: Option<Folder>,
}

/// One file to save where it is, in a folder this conversation has left. It links nothing: no turn, command, reading or
/// other write can use it.
struct Left {
    id: String,
    chat: String,
    folder: Folder,
}

/// One item the user asked to send to the trash. Its path comes from the signed request and from nowhere else. The runtime
/// only adds what it saw there, or never does when the item is excluded, and then there is no question to ask.
pub struct Trash {
    id: String,
    epoch: String,
    chat: String,
    folder: Folder,
    path: String,
    facts: Option<trash::Facts>,
}

#[derive(Default)]
pub(super) struct Cards {
    trash: Option<Trash>, // a new request takes the place of the last
    left: Option<Left>,   // here too: the page saves one file at a time
    tickets: HashMap<String, Ticket>,
    versions: HashMap<String, String>,
}

impl Cards {
    pub(super) fn version(&self, scope: &Binding, chat: &str) -> Option<&str> {
        (scope.linked && !scope.disconnected)
            .then(|| self.versions.get(chat).map_or("0", String::as_str))
    }

    /// The card and To review have something new to read.
    pub(super) fn touch(&mut self, chat: &str) {
        if let Ok(version) = new_epoch() {
            self.versions.insert(chat.to_owned(), version);
        }
    }
}

impl Commands {
    pub fn change_ticket(
        &self,
        chat: String,
        epoch: String,
        gesture: [u8; 16],
        request: Value,
    ) -> Result<Value, String> {
        let mut s = self.inner.lock().unwrap();
        let scope = s.context(&chat)?;
        if !scope.linked || scope.disconnected || epoch != s.epoch(&scope) {
            return Err("The linked folder or permissions changed.".into());
        }
        if !s.gestures.insert(gesture) {
            return Err("This request was already made.".into());
        }
        let id = new_epoch()?;
        s.change_cards.tickets.insert(
            id.clone(),
            Ticket {
                epoch,
                chat,
                request,
                left: None,
            },
        );
        Ok(Value::String(id))
    }

    /// The user saves a text typed in a folder that the conversation on screen is no longer linked to. The page supplies
    /// a revision, never a path: this session must have linked that revision to this conversation. `leaving` is the word
    /// given to the page when the user chose to save before leaving (`main.rs`): every conversation then saves its texts.
    /// The file must exist and hold the version named: nothing is created there.
    pub fn left_ticket(
        &self,
        chat: &str,
        gesture: [u8; 16],
        request: Value,
        leaving: bool,
    ) -> Result<Value, String> {
        let mut s = self.inner.lock().unwrap();
        let text = |key: &str| request[key].as_str().unwrap_or("");
        let digest = text("sha256");
        if text("verb") != "save"
            || digest.len() != 64
            || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("Link this folder again to do that.".into());
        }
        let gone = "This file’s folder is no longer known here. Link it again to save the file.";
        let (owner, folder) = s.placed(text("folder")).ok_or(gone)?;
        if owner != chat && !leaving {
            return Err("Return to the original conversation.".into());
        }
        s.reachable(&owner, &folder)?;
        if !s.gestures.insert(gesture) {
            return Err("This request was already made.".into());
        }
        let id = new_epoch()?;
        s.change_cards.tickets.insert(
            id.clone(),
            Ticket {
                epoch: String::new(),
                chat: owner.clone(),
                request,
                left: Some(folder),
            },
        );
        Ok(json!({"ticket":id, "chat":owner}))
    }

    /// The runtime redeems such a ticket once, then checks before and after it writes that the folder is still there.
    fn left_request(&self, req: &Request) -> Result<Option<Value>, String> {
        let mut s = self.inner.lock().unwrap();
        if req.action == "change_left" {
            let left = s.change_cards.left.as_ref();
            let folder = left
                .filter(|left| left.id == req.id && left.chat == req.chat)
                .map(|left| left.folder.clone())
                .ok_or("Save the file again.")?;
            s.reachable(&req.chat, &folder)?;
            return Ok(Some(json!({"id":req.id})));
        }
        let tickets = &mut s.change_cards.tickets;
        if req.action != "change_card" || tickets.get(&req.id).is_none_or(|t| t.left.is_none()) {
            return Ok(None);
        }
        let ticket = tickets.remove(&req.id).expect("found above");
        let folder = ticket.left.expect("found above");
        if ticket.chat != req.chat {
            return Err("The conversation or permissions changed.".into());
        }
        s.reachable(&req.chat, &folder)?;
        s.change_cards.left = Some(Left {
            id: req.id.clone(),
            chat: ticket.chat,
            folder: folder.clone(),
        });
        Ok(Some(
            json!({"id":req.id, "left":true, "request":ticket.request, "root":folder.path,
                  "identity":folder.identity, "folder":folder.key()?, "revision":ticket.request["folder"],
                  "storage":s.root.as_ref().map(|r| &r.path), "profile":s.profile}),
        ))
    }

    pub(super) fn change_request(&self, req: Request) -> Result<Value, String> {
        if let Some(answer) = self.left_request(&req)? {
            return Ok(answer);
        }
        let mut s = self.inner.lock().unwrap();
        let scope = s.context(&req.chat)?;
        if !scope.linked || scope.disconnected {
            return Err("Reconnect the original linked folder.".into());
        }
        if req.action == "change_event" {
            s.change_cards.versions.insert(req.chat, new_epoch()?);
            drop(s);
            self.changed();
            return Ok(json!({"id":req.id}));
        }
        let epoch = s.epoch(&scope);
        if req.action == "change_trash" {
            let facts = req.submission.ok_or("Missing item.")?;
            let facts: trash::Facts = serde_json::from_value(facts).map_err(|_| "Invalid item.")?;
            let item = s
                .change_cards
                .trash
                .as_mut()
                .filter(|item| item.id == req.id && item.chat == req.chat && item.epoch == epoch)
                .ok_or("Select the file again in this conversation.")?;
            // The question must show what it names.
            if !visible(&item.path, false) || !facts.drafts.iter().all(|name| visible(name, false))
            {
                return Err("This name cannot be shown.".into());
            }
            item.facts = Some(facts);
            return Ok(json!({"id":req.id}));
        }
        let request = if req.action == "change_card" {
            let ticket = s
                .change_cards
                .tickets
                .remove(&req.id)
                .ok_or("Select the change again in this conversation.")?;
            if ticket.chat != req.chat || ticket.epoch != epoch {
                return Err("The conversation or permissions changed.".into());
            }
            if ticket.request["verb"] == "trash" {
                s.change_cards.trash = ticket.request["path"].as_str().map(|path| Trash {
                    id: req.id.clone(),
                    epoch: epoch.clone(),
                    chat: ticket.chat,
                    folder: scope.root.clone(),
                    path: path.to_owned(),
                    facts: None,
                });
            }
            s.git_ticket(&req.id, &req.chat, &epoch, &scope, &ticket.request)?;
            Some(ticket.request)
        } else {
            None
        };
        let permissions = s.permissions_for(&scope);
        Ok(
            json!({"id":req.id, "epoch":epoch, "request":request, "root":scope.root.path,
                  "mode":permissions.mode(), "allow_edits":permissions.edits(),
                  "identity":scope.root.identity, "folder":scope.root.key()?,
                  "binding":scope.id, "revision":scope.revision,
                  "storage":s.root.as_ref().map(|r| &r.path), "profile":s.profile}),
        )
    }

    /// Take the item to ask about, once.
    pub fn trash_item(&self, chat: &str, epoch: &str, id: &str) -> Result<Trash, String> {
        let mut s = self.inner.lock().unwrap();
        s.change_cards
            .trash
            .take()
            .filter(|t| t.id == id && t.chat == chat && t.epoch == epoch && t.facts.is_some())
            .ok_or("Select the file again in this conversation.".into())
    }

    /// The user said yes. Their folder and their permissions must still be those of the request.
    pub fn trash_move(
        &self,
        item: Trash,
        act: impl FnOnce(&Path) -> Result<Option<PathBuf>, String>,
    ) -> Result<(), String> {
        {
            let mut s = self.inner.lock().unwrap();
            let scope = s.context(&item.chat)?;
            if !scope.linked || scope.disconnected || s.epoch(&scope) != item.epoch {
                return Err(
                    "The linked folder or permissions changed. Nothing was moved.".into(),
                );
            }
        }
        let facts = item.facts.ok_or("Missing item.")?;
        let folder = item.folder.open()?;
        let result = trash::carry(&item.folder.path, &folder, &item.path, &facts, act);
        // An edit of the Assistant's may no longer be as it left it.
        let version = new_epoch()?;
        let mut s = self.inner.lock().unwrap();
        s.change_cards.versions.insert(item.chat, version);
        drop(s);
        self.changed();
        result
    }
}

impl Trash {
    pub fn question(&self) -> (String, String) {
        let facts = self.facts.as_ref().expect("checked by trash_item");
        trash::question(&self.folder.path, &self.path, facts)
    }
}
