// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Authenticated GitHub.com reads under Auto. The caller has parsed
//! literal arguments separated by semicolons or newlines. Validate every step
//! before running the first one. No user text is passed to a shell.

use crate::host_process;
use std::fs::Permissions;
use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

const HOSTS: &str = ".config/gh/hosts.yml";

// gh selects the active account in hosts.yml. A replacement or edit
// invalidates that read path without reading or copying any login data.
// The device number is left out: it can change at a restart.
#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, PartialEq, Eq)]
pub struct Login(Option<(u64, i64, i64)>);

impl Login {
    pub fn current(home: &Path) -> Self {
        let file = home.join(HOSTS);
        Self(
            file.symlink_metadata()
                .ok()
                .map(|m| (m.ino(), m.ctime(), m.ctime_nsec())),
        )
    }
}

pub struct Plan {
    steps: Vec<Step>,
    login: Login,
}

enum Step {
    Query(Vec<String>),
    Echo(String),
}

const REVIEW: &str = "Only GitHub searches, lists and views with read-only options can run automatically. Review the entire script.";
const TARGET: &str = "Specify a GitHub.com repository as OWNER/REPO. Issue and pull request views also need a number.";

fn name(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with(['-', '.'])
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
}

fn repository(s: &str) -> bool {
    s.split_once('/')
        .is_some_and(|(owner, repo)| name(owner) && name(repo))
}

fn number(s: &str) -> bool {
    s.bytes().all(|c| c.is_ascii_digit()) && s.parse::<u64>().is_ok_and(|n| n > 0)
}

fn query(args: &[String]) -> Result<(), String> {
    let [group, action, rest @ ..] = args else {
        return Err(REVIEW.into());
    };
    let (group, action) = (group.as_str(), action.as_str());
    match (group, action) {
        ("search", "repos" | "issues" | "prs") | ("repo" | "pr" | "issue", "list" | "view") => (),
        _ => return Err(REVIEW.into()),
    }
    let search = group == "search";
    let view = action == "view";
    let mut positional = Vec::new();
    let mut has_repo = false;
    let mut json = false;
    let mut tokens = rest.iter().map(String::as_str);
    while let Some(arg) = tokens.next() {
        if !arg.starts_with('-') {
            positional.push(arg);
            continue;
        }
        match arg {
            "-c" | "--comments" if view && group != "repo" => continue,
            "--archived" | "--no-archived" | "--fork" | "--source" if group == "repo" && !view => {
                continue
            }
            "--draft" if (group == "pr" && !view) || action == "prs" => continue,
            "--include-prs" if action == "issues" => continue,
            _ => (),
        }
        let (flag, value) = match arg.split_once('=') {
            Some(parts) => parts,
            None => (arg, tokens.next().ok_or(REVIEW)?),
        };
        // A value must never be reinterpretable as an independent flag.
        if value.is_empty() || value.starts_with('-') {
            return Err(REVIEW.into());
        }
        match flag {
            "-R" | "--repo" if group != "repo" && action != "repos" => {
                if !repository(value) || has_repo {
                    return Err(TARGET.into());
                }
                has_repo = true;
            }
            "--owner" if search && (name(value) || value == "@me") => (),
            "-L" | "--limit" if !view && number(value) => (),
            "--json"
                if value.split(',').all(|field| {
                    !field.is_empty() && field.bytes().all(|b| b.is_ascii_alphanumeric())
                }) =>
            {
                json = true
            }
            "--state" | "--label" | "--author" | "--assignee" | "--milestone" | "--base"
            | "--head" | "--visibility" | "--language" | "--topic"
                if !view =>
            {
                ()
            }
            "--sort" | "--order" | "--match" | "--created" | "--updated" | "--closed"
            | "--involves" | "--mentions"
                if search =>
            {
                ()
            }
            "--search" | "-S" | "-s" | "-a" | "-A" | "-l" if action == "list" => (),
            _ => return Err(REVIEW.into()),
        }
    }
    // Never derive a host, repository or pull request from the checkout.
    let valid = match (group, action, positional.as_slice()) {
        ("search", _, _) => true,
        ("repo", "list", [owner]) => name(owner),
        ("repo", "view", [repo]) => repository(repo) && json,
        ("issue" | "pr", "list", []) => has_repo,
        ("issue" | "pr", "view", [id]) => has_repo && number(id),
        _ => false,
    };
    if valid {
        Ok(())
    } else if group == "repo" {
        Err("Use gh repo list OWNER or gh repo view OWNER/REPO --json FIELDS for automatic GitHub reads.".into())
    } else {
        Err(TARGET.into())
    }
}

pub fn plan(steps: &[Vec<String>], login: Login) -> Result<Plan, String> {
    let mut result = Vec::new();
    for step in steps {
        if step.iter().any(|arg| arg.chars().any(char::is_control)) {
            return Err(REVIEW.into());
        }
        match step.split_first() {
            Some((op, args)) if op == "gh" => {
                query(args)?;
                result.push(Step::Query(args.to_vec()));
            }
            Some((op, args))
                if op == "echo"
                    && args.iter().all(|s| !s.contains('\\'))
                    && !args
                        .first()
                        .is_some_and(|s| matches!(s.as_str(), "-e" | "-E" | "-n")) =>
            {
                result.push(Step::Echo(format!("{}\n", args.join(" "))));
            }
            _ => return Err(REVIEW.into()),
        }
    }
    if !result.iter().any(|s| matches!(s, Step::Query(_))) {
        return Err(REVIEW.into());
    }
    Ok(Plan {
        steps: result,
        login,
    })
}

fn executable() -> Result<PathBuf, String> {
    for prefix in ["/usr", "/opt/homebrew", "/usr/local"] {
        let path = Path::new(prefix).join("bin/gh");
        let Ok(actual) = path.canonicalize() else {
            continue;
        };
        let Ok(meta) = actual.metadata() else {
            continue;
        };
        let brew =
            actual.starts_with(Path::new(prefix).join("Cellar/gh")) && actual.ends_with("bin/gh");
        if (path == actual || brew)
            && meta.is_file()
            && meta.mode() & 0o022 == 0
            && meta.mode() & 0o111 != 0
            && (meta.uid() == 0 || meta.uid() == unsafe { libc::geteuid() })
        {
            return Ok(actual);
        }
    }
    Err("Install the GitHub CLI in a standard system or Homebrew location.".into())
}

impl Plan {
    pub fn run(
        self,
        cancel: &AtomicBool,
        output: impl Fn(&str, &[u8]) + Sync,
    ) -> Result<i32, String> {
        let gh = executable()?;
        let login = "Sign in to github.com with gh in your standard home configuration.";
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or(login)?;
        let hosts = home.join(HOSTS);
        let owned_login = hosts.metadata().is_ok_and(|info| {
            info.is_file() && info.mode() & 0o022 == 0 && info.uid() == unsafe { libc::geteuid() }
        });
        if !owned_login || hosts.canonicalize().ok().as_ref() != Some(&hosts) {
            return Err(login.into());
        }
        // gh reads its own login, including any OS keyring reference. No copy of
        // credential data, inherited tokens, user aliases or repository config.
        let scratch = tempfile::Builder::new()
            .permissions(Permissions::from_mode(0o700))
            .prefix(".square-github-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        symlink(hosts, scratch.path().join("hosts.yml")).map_err(|e| e.to_string())?;
        let mut code = 0;
        for step in self.steps {
            if cancel.load(Ordering::Acquire) {
                return Err("Command cancelled.".into());
            }
            let args = match step {
                Step::Echo(line) => {
                    output("stdout", line.as_bytes());
                    code = 0;
                    continue;
                }
                Step::Query(args) => args,
            };
            let mut command = Command::new(&gh);
            command
                .args(args)
                .current_dir(scratch.path())
                .env_clear()
                .env("HOME", &home)
                .env("PATH", "/usr/bin:/bin")
                .env("GH_HOST", "github.com")
                .env("GH_CONFIG_DIR", scratch.path())
                .env("GH_PROMPT_DISABLED", "1")
                .env("GH_NO_UPDATE_NOTIFIER", "1")
                .env("GH_NO_EXTENSION_UPDATE_NOTIFIER", "1")
                .env("GH_TELEMETRY", "0")
                .env("GH_BROWSER", "/usr/bin/false")
                .env("GH_EDITOR", "/usr/bin/false")
                .env("GH_PAGER", "cat")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_TERMINAL_PROMPT", "0")
                .env("GIT_CEILING_DIRECTORIES", scratch.path().parent().unwrap());
            for key in [
                "DBUS_SESSION_BUS_ADDRESS",
                "XDG_RUNTIME_DIR",
                "SECURITYSESSIONID",
            ] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
            // A sequence can outlive an account switch. Check again at each
            // launch and never retry a changed login with host permissions.
            if self.login.0.is_none() || self.login != Login::current(&home) {
                return Err(
                    "Your GitHub CLI configuration changed. Renew Auto before retrying.".into(),
                );
            }
            code = host_process::run_process(command, cancel, &output)?;
        }
        Ok(code)
    }
}
