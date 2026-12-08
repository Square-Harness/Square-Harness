//! The update feed (`latest-desktop.json`) for the signed updater: one entry per platform, each
//! signature checked here against the public key before the feed is written, as the app will
//! check it after downloading.

use anyhow::{bail, ensure, Context, Result};
use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::Path;

/// The updater's target key for each package label of `release::package`.
const TARGETS: &[(&str, &str, &str)] = &[
    ("Linux-x86_64", "AppImage", "linux-x86_64-appimage"),
    ("macOS-Apple-silicon", "app.tar.gz", "darwin-aarch64"),
    ("macOS-Intel", "app.tar.gz", "darwin-x86_64"),
];

fn decode(text: &str) -> Result<String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .context("not base64")?;
    Ok(String::from_utf8(bytes)?)
}

/// Check one package's signature with the maintainers' public key (as Tauri's updater does,
/// including the signed version) and return the signature text for the feed.
pub fn verify(package: &Path, pubkey: &str, version: &str) -> Result<String> {
    let key = PublicKey::decode(&decode(pubkey).context("public key")?)
        .map_err(|e| anyhow::anyhow!("public key: {e}"))?;
    let sig_path = package.with_file_name(format!(
        "{}.sig",
        package.file_name().unwrap().to_string_lossy()
    ));
    let text = fs::read_to_string(&sig_path)
        .with_context(|| format!("missing signature {}", sig_path.display()))?;
    let signature = Signature::decode(&decode(&text).context("signature")?)
        .map_err(|e| anyhow::anyhow!("signature {}: {e}", sig_path.display()))?;
    key.verify(&fs::read(package)?, &signature, true)
        .map_err(|e| anyhow::anyhow!("{} does not match its signature: {e}", package.display()))?;
    let signed = signature
        .trusted_comment()
        .split('\t')
        .find_map(|field| field.strip_prefix("version:"));
    ensure!(
        signed == Some(version),
        "{} was signed for version {signed:?}, not {version}",
        package.display()
    );
    Ok(text.trim().to_string())
}

/// `cargo xtask feed <version> <base-url> [notes-file]`: read `dist/<target>/` and write
/// `dist/latest-desktop.json`. Platforms without a signed package are left out (and listed).
pub fn write(desktop: &Path, args: &[String]) -> Result<()> {
    let (version, base, notes) = match args {
        [v, b] => (v, b, String::new()),
        [v, b, n] => (v, b, fs::read_to_string(n)?),
        _ => bail!("Usage: cargo xtask feed <version> <base-url> [notes-file]"),
    };
    let pubkey = std::env::var("SQH_UPDATER_PUBKEY")
        .ok()
        .filter(|k| !k.trim().is_empty())
        .context("SQH_UPDATER_PUBKEY (the updater's public key) is not set")?;
    let dist = desktop.join("dist");
    let mut platforms = Map::new();
    for (label, ext, target) in TARGETS {
        let name = format!("Square-Harness-{version}-{label}.{ext}");
        let found = fs::read_dir(&dist)?
            .flatten()
            .map(|e| e.path().join(&name))
            .find(|p| p.is_file());
        let Some(package) = found else {
            println!("{target}: no signed package ({name}) in {}", dist.display());
            continue;
        };
        let signature = verify(&package, &pubkey, version)?;
        let url = format!("{}/{name}", base.trim_end_matches('/'));
        println!("{target}: {url}  signature checked");
        platforms.insert(
            (*target).into(),
            json!({"signature": signature, "url": url}),
        );
    }
    ensure!(
        !platforms.is_empty(),
        "no signed package in {}",
        dist.display()
    );
    let feed = json!({
        "version": version,
        "notes": notes.trim(),
        "pub_date": now_rfc3339()?,
        "platforms": Value::Object(platforms),
    });
    let out = dist.join("latest-desktop.json");
    fs::write(&out, serde_json::to_string_pretty(&feed)? + "\n")?;
    println!("wrote {}", out.display());
    Ok(())
}

fn now_rfc3339() -> Result<String> {
    let output = std::process::Command::new("date")
        .args(["-u", "+%Y-%m-%dT%H:%M:%SZ"])
        .output()?;
    ensure!(output.status.success(), "date failed");
    Ok(String::from_utf8(output.stdout)?.trim().to_string())
}
