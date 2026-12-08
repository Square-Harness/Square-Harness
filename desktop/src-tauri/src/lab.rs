// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Whether Python Lab can run on this computer: the installed sandbox helper's own probe (a
//! confined child tries forbidden actions), run in the background when the app starts. The
//! harness checks again before its first run; this is what the launcher's pages and menu show.

use crate::settings::{private_dir, Paths};
use serde::Serialize;
use serde_json::Value;
use std::process::Command;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Status {
    Checking,
    Ready { detail: String },
    Unavailable { reason: String },
}

fn summary(report: &Value) -> String {
    match report["system"].as_str() {
        Some("linux") => {
            let mut text = format!(
                "Linux {}, Landlock ABI {}",
                report["kernel"].as_str().unwrap_or("?"),
                report["landlock_abi"]
            );
            if report["signals_scoped"] != true {
                text.push_str("; this kernel cannot keep it from signalling your other programs");
            }
            text
        }
        Some("macos") => format!("macOS {}", report["macos"].as_str().unwrap_or("?")),
        _ => String::new(),
    }
}

/// Run the helper's probe in a private scratch folder of the app.
pub fn check(paths: &Paths) -> Status {
    let helper = paths.sandbox_helper();
    if !helper.is_file() {
        return Status::Unavailable {
            reason: format!(
                "the sandbox helper is missing ({}); reinstall the app",
                helper.display()
            ),
        };
    }
    let scratch = paths.sandbox_root().join("launcher-probe");
    let _ = std::fs::remove_dir_all(&scratch);
    if let Err(e) = private_dir(&paths.sandbox_root()).and_then(|_| private_dir(&scratch)) {
        return Status::Unavailable {
            reason: format!("cannot create its folder: {e}"),
        };
    }
    let output = Command::new(&helper)
        .arg("probe")
        .arg("--scratch")
        .arg(&scratch)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .output();
    let _ = std::fs::remove_dir_all(&scratch);
    let output = match output {
        Ok(output) => output,
        Err(e) => {
            return Status::Unavailable {
                reason: format!("the sandbox helper did not start: {e}"),
            }
        }
    };
    let report: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
    if report["ok"] == true {
        Status::Ready {
            detail: summary(&report),
        }
    } else {
        let reason = report["reason"]
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| String::from_utf8_lossy(&output.stderr).trim().to_string());
        Status::Unavailable {
            reason: if reason.is_empty() {
                format!("the sandbox check failed ({})", output.status)
            } else {
                reason
            },
        }
    }
}

pub fn spawn(paths: Paths, slot: Arc<Mutex<Status>>) {
    std::thread::spawn(move || {
        let status = check(&paths);
        *slot.lock().unwrap() = status;
    });
}

pub fn describe(status: &Status) -> String {
    match status {
        Status::Checking => "Python Lab: checking the sandbox on this computer…".into(),
        Status::Ready { detail } => format!(
            "Python Lab runs your experiments in the app's own sandbox: no network, and no access to \
             your files outside the experiment's own folder ({detail})."
        ),
        Status::Unavailable { reason } => format!(
            "Python Lab is turned off on this computer: {reason}.\n\nEverything else works; \
             computations are then done by hand by the model, and it says so."
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_helper_is_reported_not_fatal() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths {
            data: dir.path().join("data"),
            python: dir.path().join("resources/python"),
        };
        match check(&paths) {
            Status::Unavailable { reason } => assert!(reason.contains("missing"), "{reason}"),
            other => panic!("{other:?}"),
        }
        assert!(!dir.path().join("data/sandbox/launcher-probe").exists());
    }
}
