//! The update feed: one signed package per platform for the app's updater, and the files that the
//! website offers. `feed` writes it for a draft, `verify` checks what the public can download, and
//! `promote` moves the website to it.

use crate::python::digest;
use crate::release::parse;
use anyhow::{bail, ensure, Context, Result};
use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use serde_json::{json, Map, Value};
use std::fmt::Write;
use std::fs;
use std::path::Path;
use std::process::Command;

struct Platform {
    /// The package label of `release::package`.
    label: &'static str,
    /// The updater's key, and the extension of the package that it installs.
    target: &'static str,
    updates: &'static str,
    /// For the download page.
    system: &'static str,
    name: &'static str,
    needs: &'static str,
    installers: &'static [(&'static str, &'static str)],
}

const PLATFORMS: &[Platform] = &[
    Platform {
        label: "macOS-Apple-silicon",
        target: "darwin-aarch64",
        updates: "app.tar.gz",
        system: "mac",
        name: "Mac with Apple silicon",
        needs: "macOS 14 or later",
        installers: &[("dmg", "disk image")],
    },
    Platform {
        label: "Linux-x86_64",
        target: "linux-x86_64-appimage",
        updates: "AppImage",
        system: "linux",
        name: "Linux on x86-64",
        needs: "Ubuntu 22.04 or later, or a system as recent",
        installers: &[("deb", "for Ubuntu and Debian"), ("AppImage", "AppImage")],
    },
];

fn decode(text: &str) -> Result<String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .context("not base64")?;
    Ok(String::from_utf8(bytes)?)
}

fn public_key() -> Result<String> {
    std::env::var("SQH_UPDATER_PUBKEY")
        .ok()
        .filter(|k| !k.trim().is_empty())
        .context("SQH_UPDATER_PUBKEY (the updater's public key) is not set")
}

pub fn parse_key(pubkey: &str) -> Result<PublicKey> {
    PublicKey::decode(&decode(pubkey).context("public key")?)
        .map_err(|e| anyhow::anyhow!("public key: {e}"))
}

/// Check a package against its signature with the maintainers' public key, including the signed
/// version, as the installed app does.
fn check_signature(package: &Path, text: &str, pubkey: &str, version: &str) -> Result<()> {
    let key = parse_key(pubkey)?;
    let signature = Signature::decode(&decode(text).context("signature")?)
        .map_err(|e| anyhow::anyhow!("signature of {}: {e}", package.display()))?;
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
    Ok(())
}

/// Read the signature beside a package, check it and return its text for the feed.
pub fn verify(package: &Path, pubkey: &str, version: &str) -> Result<String> {
    let name = package.file_name().unwrap().to_string_lossy();
    let path = package.with_file_name(format!("{name}.sig"));
    let text = fs::read_to_string(&path)
        .with_context(|| format!("missing signature {}", path.display()))?;
    check_signature(package, &text, pubkey, version)?;
    Ok(text.trim().to_string())
}

/// `feed <version> <assets> <base-url> <notes-file> <platform>...` writes `<assets>/feed.json`.
/// Every named platform must be complete: a release is offered for all of them or not at all.
pub fn write(args: &[String]) -> Result<()> {
    let [version, assets, base, notes, labels @ ..] = args else {
        bail!("Usage: cargo xtask feed <version> <assets> <base-url> <notes-file> <platform>...");
    };
    let parsed = parse(version)?;
    let version = &parsed.semver;
    let assets = Path::new(assets);
    let base = base.trim_end_matches('/');
    // GitHub shows a release beside its files. The website links to it.
    let page = base.replacen("/releases/download/", "/releases/tag/", 1);
    let notes = fs::read_to_string(notes)?;
    ensure!(!notes.trim().is_empty(), "The release notes are empty");
    ensure!(!labels.is_empty(), "Name the platforms of this release");
    let pubkey = public_key()?;
    let mut updates = Map::new();
    let mut downloads = Vec::new();
    for label in labels {
        let platform = PLATFORMS
            .iter()
            .find(|p| p.label == label)
            .with_context(|| format!("{label} has no public package"))?;
        let file = |ext: &str| format!("Square-Harness-{version}-{label}.{ext}");
        let package = file(platform.updates);
        let signature = verify(&assets.join(&package), &pubkey, version)?;
        updates.insert(
            platform.target.into(),
            json!({"signature": signature, "url": format!("{base}/{package}")}),
        );
        for (ext, _) in platform.installers {
            let name = file(ext);
            let path = assets.join(&name);
            let sum = digest(&path).with_context(|| format!("missing package {name}"))?;
            let listed = fs::read_to_string(assets.join(format!("{name}.sha256")))
                .with_context(|| format!("missing checksum of {name}"))?;
            ensure!(
                listed.split_whitespace().next() == Some(sum.as_str()),
                "{name} differs from its checksum"
            );
            downloads.push(json!({
                "platform": label,
                "kind": ext,
                "file": name,
                "url": format!("{base}/{name}"),
                "bytes": path.metadata()?.len(),
                "sha256": sum,
            }));
        }
        println!("{label}: complete, signature checked");
    }
    let feed = json!({
        "version": version,
        "notes": notes.trim(),
        "pub_date": now_rfc3339()?,
        "page": page,
        "platforms": Value::Object(updates),
        "downloads": downloads,
    });
    let out = assets.join("feed.json");
    fs::write(&out, serde_json::to_string_pretty(&feed)? + "\n")?;
    println!("wrote {}", out.display());
    Ok(())
}

fn fetch(url: &str, to: &Path) -> Result<()> {
    // Plain HTTP only reaches a rehearsal server on this computer.
    let local = url.starts_with("http://127.0.0.1:");
    ensure!(local || url.starts_with("https://"), "{url} is not HTTPS");
    let protocols = if local { "=http" } else { "=https" };
    super::run(
        Command::new("curl")
            .args(["--fail", "--location", "--silent", "--show-error"])
            .args(["--retry", "3", "--proto", protocols, "--output"])
            .arg(to)
            .arg(url),
    )
    .with_context(|| format!("downloading {url}"))
}

/// Download every file that a feed names, as a new user or an installed app would, and compare it
/// with the feed. The argument is a file or the address of the live feed.
pub fn verify_published(feed: &str) -> Result<Value> {
    let scratch = tempfile::tempdir()?;
    let text = if feed.starts_with("http") {
        let path = scratch.path().join("feed.json");
        fetch(feed, &path)?;
        fs::read_to_string(path)?
    } else {
        fs::read_to_string(feed)?
    };
    let feed: Value = serde_json::from_str(&text).context("reading the feed")?;
    let version = feed["version"].as_str().context("no version in the feed")?;
    let pubkey = public_key()?;
    let path = scratch.path().join("package");
    // The page shows these in commands that people paste into a terminal.
    let plain = |text: &str| {
        let allowed = |b: u8| b.is_ascii_alphanumeric() || b"._-/:".contains(&b);
        text.bytes().all(allowed)
    };
    ensure!(
        feed["page"].as_str().is_some_and(plain) && feed["pub_date"].as_str().is_some_and(plain),
        "The release page or its date is unusual"
    );
    // The page would skip a file of a platform it does not know, or an update without an installer.
    let files = feed["downloads"].as_array().context("no downloads")?;
    let known = |file: &Value| PLATFORMS.iter().any(|p| file["platform"] == p.label);
    ensure!(files.iter().all(known), "A file is for an unknown platform");
    for p in PLATFORMS {
        let mine: Vec<_> = files.iter().filter(|f| f["platform"] == p.label).collect();
        let has = |ext: &str| mine.iter().any(|f| f["kind"] == ext);
        let updates = feed["platforms"][p.target].is_object();
        ensure!(
            mine.is_empty() && !updates
                || updates
                    && mine.len() == p.installers.len()
                    && p.installers.iter().all(|(ext, _)| has(ext)),
            "{} is incomplete",
            p.label
        );
    }
    for item in files {
        let (url, sum) = (item["url"].as_str(), item["sha256"].as_str());
        let (url, sum) = url.zip(sum).context("incomplete download entry")?;
        ensure!(
            plain(url) && url.rsplit('/').next() == item["file"].as_str(),
            "{url} has an unusual name"
        );
        fetch(url, &path)?;
        ensure!(
            Some(path.metadata()?.len()) == item["bytes"].as_u64() && digest(&path)? == sum,
            "{url} is not the file that was tested"
        );
        println!("{url}  checksum matches");
    }
    let updates = feed["platforms"].as_object().context("no platforms")?;
    ensure!(!updates.is_empty(), "no platforms");
    for item in updates.values() {
        let (url, signature) = (item["url"].as_str(), item["signature"].as_str());
        let (url, signature) = url.zip(signature).context("incomplete platform entry")?;
        fetch(url, &path)?;
        check_signature(&path, signature, &pubkey, version)?;
        println!("{url}  signature checked");
    }
    Ok(feed)
}

/// `promote <feed> <site>`: check the public files, then write the feed and the download page in a
/// checkout of the website. Publishing that change is a separate decision, and reverting it
/// withdraws the version.
pub fn promote(args: &[String]) -> Result<()> {
    let (feed, site, public_beta) = match args {
        [feed, site] => (feed, site, false),
        [feed, site, flag] if flag == "--public-beta" => (feed, site, true),
        _ => bail!("Usage: cargo xtask promote <feed> <site> [--public-beta]"),
    };
    let feed = verify_published(feed)?;
    let version = parse(feed["version"].as_str().unwrap_or_default())?;
    let folder = Path::new(site).join("desktop");
    let page = Path::new(site).join("download.html");
    let read = |channel: &str| -> Result<Option<Value>> {
        let path = folder.join(format!("{channel}.json"));
        if !path.try_exists()? {
            return Ok(None);
        }
        Ok(Some(serde_json::from_slice(&fs::read(path)?)?))
    };
    let order = |feed: &Value| -> Result<_> {
        Ok(parse(feed["version"].as_str().unwrap_or_default())?.order)
    };
    let newer = |channel: &str| -> Result<bool> {
        Ok(match read(channel)? {
            Some(current) => version.order > order(&current)?,
            None => true,
        })
    };
    let channel = version.channel();
    if public_beta {
        ensure!(version.semver.contains("-beta."), "Choose a beta release");
        ensure!(
            read("stable")?.is_none(),
            "A beta cannot replace stable downloads"
        );
    }
    let current = read(channel)?;
    if let Some(current) = &current {
        ensure!(
            current["version"] != feed["version"] || *current == feed,
            "{} is already published with other files. Give a rebuilt app a new version.",
            version.semver
        );
        ensure!(
            version.order >= order(current)?,
            "The website already offers {}. To withdraw it, revert its change to the website.",
            current["version"]
        );
    }
    let text = serde_json::to_string_pretty(&feed)? + "\n";
    let mut changes = vec![(folder.join(format!("{channel}.json")), text.clone())];
    // Testers move on to the final version. A beta never changes the stable feed.
    if channel == "stable" && newer("preview")? {
        changes.push((folder.join("preview.json"), text));
    }
    if channel == "stable" || public_beta {
        let html = render_page(&page, &cards(&feed)?, &command_blocks(&feed)?)?;
        changes.push((page, html));
    }
    fs::create_dir_all(&folder)?;
    for (path, text) in changes {
        fs::write(&path, text)?;
        println!("wrote {}", path.display());
    }
    Ok(())
}

/// Check the same template before a stable build and when moving its feed. Both sections
/// have to survive the edit so that the next release can still find them.
pub fn render_page(page: &Path, downloads: &str, commands: &str) -> Result<String> {
    let mut html =
        fs::read_to_string(page).with_context(|| format!("reading {}", page.display()))?;
    let mut edits = Vec::new();
    for (name, body) in [("downloads", downloads), ("commands", commands)] {
        let marker = |prefix| -> Result<_> {
            let tag = format!("<!-- {prefix}{name} -->");
            let mut matches = html.match_indices(&tag);
            let (index, _) = matches
                .next()
                .with_context(|| format!("the page has no {tag}"))?;
            ensure!(matches.next().is_none(), "the page repeats {tag}");
            Ok(index..index + tag.len())
        };
        let range = marker("")?.end..marker("/")?.start;
        ensure!(range.start <= range.end, "reversed {name} markers");
        edits.push((range, body));
    }
    edits.sort_by_key(|(range, _)| range.start);
    ensure!(
        edits[0].0.end < edits[1].0.start,
        "overlapping download page sections"
    );
    for (range, body) in edits.into_iter().rev() {
        html.replace_range(range, &format!("\n{body}"));
    }
    Ok(html)
}

fn offered(feed: &Value) -> Result<Vec<(&'static Platform, Vec<&Value>)>> {
    let items = feed["downloads"].as_array().context("no downloads")?;
    Ok(PLATFORMS
        .iter()
        .map(|p| {
            let files = items.iter().filter(|i| i["platform"] == p.label).collect();
            (p, files)
        })
        .filter(|(_, files): &(_, Vec<_>)| !files.is_empty())
        .collect())
}

fn cards(feed: &Value) -> Result<String> {
    let version = feed["version"].as_str().unwrap_or_default();
    let mut out = String::new();
    let beta = parse(version)?.channel() == "preview";
    let badge = if beta {
        r#"<span class="release-badge">Public beta</span> "#
    } else {
        ""
    };
    let date = feed["pub_date"].as_str().unwrap_or_default();
    let date = date.get(..10).context("no date")?;
    writeln!(
        out,
        "<p class=\"release-version\">{badge}Version {version}, <time datetime=\"{date}\">{date}</time>. \
         <a href=\"{}\">What is new</a></p>\n<ul class=\"downloads\">",
        feed["page"].as_str().context("no release page")?
    )?;
    for (platform, files) in offered(feed)? {
        writeln!(
            out,
            "<li data-system=\"{}\">\n<h2>{}</h2>\n<p>{}</p>",
            platform.system, platform.name, platform.needs
        )?;
        for (i, file) in files.iter().enumerate() {
            let kind = platform
                .installers
                .iter()
                .find(|(ext, _)| file["kind"] == *ext)
                .map(|(_, kind)| kind)
                .context("unknown package kind")?;
            if beta && platform.system == "mac" {
                writeln!(out, "<p>This beta is not notarized by Apple. Review the command before running it.</p>\n\
                     <a class=\"btn btn-large btn-primary\" href=\"#install-mac\">Install from Terminal</a>")?;
            } else {
                writeln!(
                    out,
                    "<a class=\"btn btn-large{}\" href=\"{}\">Download {kind}</a>",
                    if i == 0 { " btn-primary" } else { "" },
                    file["url"].as_str().unwrap_or_default(),
                )?;
            }
            writeln!(
                out,
                "<p>{} MB</p>\n\
                 <details><summary>SHA-256 checksum</summary><code>{}</code></details>",
                file["bytes"]
                    .as_u64()
                    .unwrap_or_default()
                    .div_ceil(1_000_000),
                file["sha256"].as_str().unwrap_or_default()
            )?;
        }
        writeln!(out, "</li>")?;
    }
    writeln!(out, "</ul>")?;
    Ok(out)
}

/// Stage and check the whole app on the destination volume. Like the Mac updater, use
/// renamex_np via the system's JavaScript bridge. RENAME_SWAP (2) exchanges directories
/// in one operation. RENAME_EXCL (4) installs a first copy only if the name is still free.
/// In either case the cleanup can remove the staged path, never the installed path.
fn mac_install(file: &str) -> String {
    format!(
        r#"(
  app="/Applications/Square Harness.app"
  stage=$(mktemp -d /Applications/.sqh.XXXXXXXX) || exit 1
  new="$stage/Square Harness.app"
  trap 'rm -rf "$new"; rmdir "$stage"' EXIT
  (
    hdiutil attach -nobrowse -readonly -mountpoint "$stage/disk" {file} || exit 1
    trap 'hdiutil detach "$stage/disk" || exit 1' EXIT
    ditto "$stage/disk/Square Harness.app" "$new"
  ) || exit 1
  [ -x "$new/Contents/MacOS/square-harness-desktop" ] || exit 1
  codesign --verify --deep --strict "$new" || exit 1
  mode=4
  if [ -e "$app" ]; then
    if [ ! -x "$app/Contents/MacOS/square-harness-desktop" ]; then
      echo "Cannot identify the app already at $app. Left it in place." >&2
      exit 1
    fi
    mode=2
  fi
  osascript -l JavaScript -e 'function run([from, to, mode]) {{
    ObjC.import("stdio")
    if ($.renamex_np(from, to, Number(mode))) throw Error("Could not install Square Harness")
  }}' "$new" "$app" "$mode"
)"#
    )
}

/// The commands that install each package from a terminal, under the name of its system.
fn commands(feed: &Value) -> Result<Vec<(&'static str, &'static str, String)>> {
    let mut out = Vec::new();
    for (platform, files) in offered(feed)? {
        for item in files {
            let (file, url) = (
                item["file"].as_str().unwrap_or_default(),
                item["url"].as_str().unwrap_or_default(),
            );
            let (check, install) = match item["kind"].as_str().unwrap_or_default() {
                "dmg" => ("shasum -a 256 -c", mac_install(file)),
                "deb" => ("sha256sum -c", format!("sudo apt install ./{file}")),
                "AppImage" => ("sha256sum -c", format!("chmod +x {file} &&\n./{file}")),
                kind => bail!("no instructions for {kind}"),
            };
            // Ubuntu and Debian desktops come with curl or wget, depending on the version.
            let get = match item["kind"].as_str() {
                Some("deb") => format!("(curl -fLO {url} ||\n wget -O {file} {url})"),
                _ => format!("curl -fLO {url}"),
            };
            let (id, system) = match item["kind"].as_str() {
                Some("deb") => ("deb", "Ubuntu and Debian on x86-64"),
                Some("AppImage") => ("appimage", "Other Linux on x86-64"),
                _ => ("mac", platform.name),
            };
            let sum = item["sha256"].as_str().unwrap_or_default();
            out.push((
                id,
                system,
                format!("{get} &&\necho \"{sum}  {file}\" | {check} &&\n{install}"),
            ));
        }
    }
    Ok(out)
}

fn command_blocks(feed: &Value) -> Result<String> {
    let mut out = String::new();
    for (id, system, text) in commands(feed)? {
        writeln!(
            out,
            "<div class=\"code\" id=\"install-{id}\">\n<div class=\"code-head\">{system}</div>\n\
             <pre tabindex=\"0\">{}</pre>\n</div>",
            text.replace('&', "&amp;")
        )?;
    }
    Ok(out)
}

/// What GitHub says beside the files. Testers of a prerelease
/// find the commands here.
pub fn describe(feed: &Path) -> Result<String> {
    let feed: Value = serde_json::from_slice(&fs::read(feed)?)?;
    let mut out = feed["notes"].as_str().context("no notes")?.to_owned() + "\n";
    if parse(feed["version"].as_str().context("no version")?)?.channel() == "preview" {
        out +=
            "\n## Install this prerelease from a terminal\n\nQuit Square Harness first if it is \
                open. On a Mac, use these commands rather than your browser: macOS can block a \
                prerelease that a browser downloaded.\n";
        for (_, system, text) in commands(&feed)? {
            write!(out, "\n**{system}**\n\n```sh\n{text}\n```\n")?;
        }
    }
    Ok(out)
}

fn now_rfc3339() -> Result<String> {
    let output = Command::new("date")
        .args(["-u", "+%Y-%m-%dT%H:%M:%SZ"])
        .output()?;
    ensure!(output.status.success(), "date failed");
    Ok(String::from_utf8(output.stdout)?.trim().to_string())
}
