// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Build the Python Lab sandbox helper and place it next to the bundled Python.
use anyhow::{Context, Result};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

pub fn build(desktop: &Path, target: &str) -> Result<()> {
    super::run(Command::new("cargo").current_dir(desktop).args([
        "build",
        "--release",
        "--locked",
        "--package",
        "sqh-sandbox",
        "--target",
        target,
    ]))?;
    let metadata = Command::new("cargo")
        .current_dir(desktop)
        .args(["metadata", "--format-version", "1", "--no-deps", "--locked"])
        .output()?;
    anyhow::ensure!(
        metadata.status.success(),
        "Could not locate the Cargo target directory"
    );
    let info: serde_json::Value = serde_json::from_slice(&metadata.stdout)?;
    let built = Path::new(
        info["target_directory"]
            .as_str()
            .context("missing Cargo target directory")?,
    )
    .join(target)
    .join("release/sqh-sandbox");
    let resources = desktop.join("src-tauri/resources");
    fs::create_dir_all(&resources)?;
    let stage = tempfile::tempdir_in(&resources)?;
    let folder = stage.path().join("sandbox");
    fs::create_dir(&folder)?;
    let helper = folder.join("sqh-sandbox");
    fs::copy(&built, &helper).with_context(|| format!("copying {}", built.display()))?;
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o755))?;
    super::replace(&folder, &resources.join("sandbox"))
}
