// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

use std::{env, process::Command};

fn git(args: &[&str]) -> Option<String> {
    let result = Command::new("git")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args)
        .output()
        .ok()?;
    result
        .status
        .success()
        .then(|| String::from_utf8_lossy(&result.stdout).trim().to_owned())
}

fn source() -> String {
    let revision = env::var("GITHUB_SHA")
        .ok()
        .filter(|s| s.len() >= 12 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        .or_else(|| git(&["rev-parse", "--verify", "HEAD"]));
    let short = revision
        .as_deref()
        .and_then(|s| s.get(..12))
        .unwrap_or("unknown revision");
    if let Some(run) = env::var("GITHUB_RUN_NUMBER")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
    {
        let attempt = env::var("GITHUB_RUN_ATTEMPT")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(1);
        return format!("{short} · CI #{run}.{attempt}");
    }

    // Worktrees may have a .git file. Ask Git where HEAD and its branch ref actually live.
    for name in [
        Some("HEAD".to_owned()),
        git(&["symbolic-ref", "-q", "HEAD"]),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(path) = git(&["rev-parse", "--git-path", &name]) {
            println!("cargo:rerun-if-changed={path}");
        }
    }
    let edits = git(&["status", "--porcelain"]).is_some_and(|s| !s.is_empty());
    if edits {
        format!("{short} + local edits")
    } else {
        short.to_owned()
    }
}

fn main() {
    for name in [
        "GITHUB_SHA",
        "GITHUB_RUN_NUMBER",
        "GITHUB_RUN_ATTEMPT",
        "RELEASE_TAG",
    ] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    for path in ["src", "../pages", "../runtime"] {
        println!("cargo:rerun-if-changed={path}");
    }
    println!("cargo:rustc-env=SQUARE_BUILD_SOURCE={}", source());
    tauri_build::build()
}
