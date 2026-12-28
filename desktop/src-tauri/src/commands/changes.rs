// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! The trusted card signs a decision. A loopback client can only redeem its
//! opaque ticket once, for the same chat and the same folder permission epoch.
use super::{new_epoch, Binding, Commands, Request};
use serde_json::{json, Value};
use std::collections::HashMap;

struct Ticket {
    epoch: String,
    chat: String,
    request: Value,
}

#[derive(Default)]
pub(super) struct Cards {
    tickets: HashMap<String, Ticket>,
    versions: HashMap<String, String>,
}

impl Cards {
    pub(super) fn version(&self, scope: &Binding, chat: &str) -> Option<&str> {
        (scope.linked && !scope.disconnected)
            .then(|| self.versions.get(chat).map_or("0", String::as_str))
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
            },
        );
        Ok(Value::String(id))
    }

    pub(super) fn change_request(&self, req: Request) -> Result<Value, String> {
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
        let request = if req.action == "change_card" {
            let ticket = s
                .change_cards
                .tickets
                .remove(&req.id)
                .ok_or("Select the change again in this conversation.")?;
            if ticket.chat != req.chat || ticket.epoch != epoch {
                return Err("The conversation or permissions changed.".into());
            }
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
}
