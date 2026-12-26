use anyhow::{bail, ensure, Context, Result};
use regex::Regex;
use serde_json::json;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

pub struct Version {
    pub numeric: String,
    pub semver: String,
    debian: String,
    /// Prereleases come before their final version.
    pub order: (u64, u64, u64, u8, u64),
}

impl Version {
    /// Final versions and prereleases have separate feeds, so a tester's build never reaches others.
    pub fn channel(&self) -> &'static str {
        if self.semver.contains('-') {
            "preview"
        } else {
            "stable"
        }
    }
}

/// Where the installed apps look for updates and the download page finds the current files.
pub const FEEDS: &str = "https://squareharness.org/desktop";

/// What Tauri's packager for AppImages runs: where it looks for each program, and the exact file.
/// It would otherwise download them itself and run them unchecked. The last one starts every
/// AppImage that we publish.
const APPIMAGE_TOOLS: &[(&str, &str, &str)] = &[
    (
        "AppRun-x86_64",
        "https://github.com/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64",
        "f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f",
    ),
    (
        "linuxdeploy-07333c6-x86_64.AppImage",
        "https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage",
        "36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62",
    ),
    (
        "linuxdeploy-plugin-appimage.AppImage",
        "https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1/linuxdeploy-plugin-appimage-x86_64.AppImage",
        "992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3",
    ),
    (
        "runtime-x86_64",
        "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64",
        "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
    ),
];

/// Compiling runs the build scripts of every dependency. Bundling only runs the packaging tools,
/// so a release compiles in one job without secrets and bundles in another that can sign.
#[derive(Clone, Copy, PartialEq)]
pub enum Step {
    Compile,
    Bundle,
    All,
}

pub fn parse(s: &str) -> Result<Version> {
    let pattern = Regex::new(
        r"^(?:desktop-v|v)?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-?(a|alpha|b|beta|rc)\.?([0-9]+))?$",
    )?;
    let fields = pattern.captures(s).context("expected X.Y.Z or X.Y.ZrcN")?;
    let numeric = format!("{}.{}.{}", &fields[1], &fields[2], &fields[3]);
    let (semver, debian, rank, n) = if let Some(pre) = fields.get(4) {
        let (label, rank) = match pre.as_str() {
            "a" | "alpha" => ("alpha", 0),
            "b" | "beta" => ("beta", 1),
            _ => ("rc", 2),
        };
        let n = fields[5].parse::<u64>()?;
        (
            format!("{numeric}-{label}.{n}"),
            format!("{numeric}~{label}{n}"),
            rank,
            n,
        )
    } else {
        (numeric.clone(), numeric.clone(), 3, 0)
    };
    Ok(Version {
        numeric,
        semver,
        debian,
        order: (
            fields[1].parse()?,
            fields[2].parse()?,
            fields[3].parse()?,
            rank,
            n,
        ),
    })
}

fn version(desktop: &Path, tag: Option<&str>) -> Result<Version> {
    let init = fs::read_to_string(desktop.parent().unwrap().join("mathagent/__init__.py"))?;
    let raw = init
        .lines()
        .find_map(|s| s.strip_prefix("__version__ = '")?.strip_suffix('\''))
        .context("missing mathagent.__version__")?;
    let version = parse(raw)?;
    if let Some(tag) = tag {
        // The desktop launcher can be in preview while its bundled engine is stable.
        let package = parse(tag)?;
        ensure!(
            package.semver == version.semver
                || (version.channel() == "stable"
                    && package.channel() == "preview"
                    && package.numeric == version.numeric),
            "tag {tag} differs from package {raw}"
        );
        return Ok(package);
    }
    Ok(version)
}

pub fn print_version(desktop: &Path, args: &[String]) -> Result<()> {
    let tag = match args {
        [] => None,
        [flag, value] if flag == "--tag" => Some(value.as_str()),
        _ => bail!("Usage: cargo xtask version [--tag TAG]"),
    };
    println!("{}", version(desktop, tag)?.semver);
    Ok(())
}

fn debian_metadata(src: &Path, dst: &Path, version: &Version) -> Result<()> {
    if version.debian == version.semver {
        fs::copy(src, dst)?;
        return Ok(());
    }
    let scratch = tempfile::tempdir()?;
    let tree = scratch.path().join("unpacked");
    super::run(
        Command::new("dpkg-deb")
            .arg("--raw-extract")
            .arg(src)
            .arg(&tree),
    )?;
    let control = tree.join("DEBIAN/control");
    let text = fs::read_to_string(&control)?;
    let re = Regex::new(r"(?m)^Version: [^\r\n]+$")?;
    ensure!(
        re.find_iter(&text).count() == 1,
        "Missing or duplicate Debian Version field"
    );
    fs::write(
        control,
        re.replace(&text, format!("Version: {}", version.debian))
            .as_bytes(),
    )?;
    super::run(
        Command::new("dpkg-deb")
            .args(["--root-owner-group", "--build"])
            .arg(&tree)
            .arg(dst),
    )
}

/// Put checked copies where Tauri looks for them, in a cache folder of our own.
fn appimage_tools(desktop: &Path) -> Result<std::path::PathBuf> {
    let home = desktop.join(".cache/bundler");
    let folder = home.join("tauri");
    fs::create_dir_all(&folder)?;
    for (name, url, hash) in APPIMAGE_TOOLS {
        let checked = super::python::get(&desktop.join(".cache/downloads"), url, hash)?;
        let path = folder.join(name);
        // Tauri edits its copy, so start from the checked one each time.
        fs::copy(checked, &path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755))?;
    }
    Ok(home)
}

/// Sign every program inside the resources before the bundle seals them. Apple's notary service
/// refuses an app with one nested file that lacks the developer's signature.
fn sign_resources(desktop: &Path, identity: &str) -> Result<()> {
    for file in super::python::mach_o(&desktop.join("src-tauri/resources"))? {
        super::run(
            Command::new("codesign")
                .args(["--force", "--options", "runtime", "--timestamp", "--sign"])
                .arg(identity)
                .arg(file),
        )?;
    }
    Ok(())
}

/// Tauri notarizes the app. The disk image is what people download, so it needs its own ticket to
/// open without a warning or a network connection.
fn notarize(image: &Path) -> Result<()> {
    let value = |name: &str| std::env::var(name).with_context(|| format!("{name} is not set"));
    super::run(
        Command::new("xcrun")
            .args(["notarytool", "submit", "--wait", "--key"])
            .arg(value("APPLE_API_KEY_PATH")?)
            .args(["--key-id", &value("APPLE_API_KEY")?])
            .args(["--issuer", &value("APPLE_API_ISSUER")?])
            .arg(image),
    )?;
    // A refused submission has no ticket, so this fails.
    super::run(Command::new("xcrun").args(["stapler", "staple"]).arg(image))?;
    super::run(
        Command::new("spctl")
            .args(["--assess", "--type", "open", "--verbose=2"])
            .args(["--context", "context:primary-signature"])
            .arg(image),
    )
}

/// What a person's Mac checks when it opens a downloaded app.
fn check_gatekeeper(app: &Path) -> Result<()> {
    super::run(Command::new("xcrun").args(["stapler", "validate"]).arg(app))?;
    super::run(
        Command::new("spctl")
            .args(["--assess", "--type", "execute", "--verbose=2"])
            .arg(app),
    )
}

pub fn package(desktop: &Path, target: &str, step: Step) -> Result<()> {
    let release_tag = std::env::var("RELEASE_TAG").ok().filter(|s| !s.is_empty());
    let version = version(desktop, release_tag.as_deref())?;
    let build = std::env::var("GITHUB_RUN_NUMBER")
        .unwrap_or_else(|_| "0".into())
        .parse::<u64>()?;
    let mac = cfg!(target_os = "macos");
    let mut config = json!({"version": version.semver});
    let plist = tempfile::Builder::new().suffix(".plist").tempfile()?;
    let identity = std::env::var("APPLE_SIGNING_IDENTITY").unwrap_or_default();
    let apple = !matches!(identity.as_str(), "" | "-");
    if mac {
        // Finder shows a numeric version. The app and its signed updates keep the exact one, or a
        // release candidate would never see its final release as newer.
        fs::write(
            plist.path(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \
                 \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\
                 <key>CFBundleShortVersionString</key><string>{}</string></dict></plist>\n",
                version.numeric
            ),
        )?;
        config["bundle"]["macOS"] = json!({
            "bundleVersion": format!("{}.{build}", version.numeric),
            "minimumSystemVersion": "14.0",
            "infoPlist": plist.path(),
        });
        if apple {
            config["bundle"]["macOS"]["signingIdentity"] = json!(identity);
        }
    }
    // Signed updates: the public key goes into the app. The packaging tools never see the private
    // key. Only a test build has it here. A release signs in a job of its own.
    let pubkey = std::env::var("SQH_UPDATER_PUBKEY").unwrap_or_default();
    let signing = std::env::var("TAURI_SIGNING_PRIVATE_KEY").is_ok_and(|k| !k.trim().is_empty());
    if !pubkey.trim().is_empty() {
        // During a change of keys, the packages are signed with the old key and the app trusts
        // the next one.
        let next = std::env::var("SQH_UPDATER_NEXT_PUBKEY").unwrap_or_default();
        let trusted = if next.trim().is_empty() {
            pubkey.trim()
        } else {
            ensure!(
                version.channel() == "stable",
                "Change the key with a final version: other copies never see a prerelease"
            );
            next.trim()
        };
        super::feed::parse_key(trusted)?; // an app with a wrong key could never update again
        config["plugins"]["updater"]["pubkey"] = json!(trusted);
        config["plugins"]["updater"]["requireSignedVersion"] = json!(true);
        config["plugins"]["updater"]["endpoints"] =
            json!([format!("{FEEDS}/{}.json", version.channel())]);
    }
    // A release never falls back to a package that cannot update. A final version is also one that
    // a Mac opens after a browser download. Testers install a prerelease from a terminal, where a
    // Mac does not ask for Apple's signature.
    if release_tag.is_some() {
        ensure!(
            !pubkey.trim().is_empty(),
            "A release needs SQH_UPDATER_PUBKEY"
        );
        ensure!(
            !signing,
            "Keep TAURI_SIGNING_PRIVATE_KEY out of this job (desktop-release.yml)"
        );
        ensure!(
            step == Step::Compile || !mac || apple || version.channel() == "preview",
            "A final version for Mac needs APPLE_SIGNING_IDENTITY"
        );
        if step != Step::Compile && mac && !apple {
            println!("::warning::No Apple signature: testers install this from a terminal.");
        }
    }
    if let Ok(endpoint) = std::env::var("SQH_UPDATER_ENDPOINT") {
        ensure!(
            release_tag.is_none(),
            "SQH_UPDATER_ENDPOINT is for test builds only"
        );
        config["plugins"]["updater"]["endpoints"] = json!([endpoint]);
        // Only for a local signed test feed (http://127.0.0.1); never in a release.
        if std::env::var("SQH_UPDATER_INSECURE_TEST").as_deref() == Ok("1") {
            config["plugins"]["updater"]["dangerousInsecureTransportProtocol"] = json!(true);
        }
    }
    ensure!(
        !signing || !pubkey.trim().is_empty(),
        "TAURI_SIGNING_PRIVATE_KEY needs SQH_UPDATER_PUBKEY"
    );
    let extensions: &[&str] = if mac { &["dmg"] } else { &["deb", "AppImage"] };
    let bundles = if mac { "app,dmg" } else { "deb,appimage" };
    let label = match target {
        "aarch64-apple-darwin" => "macOS-Apple-silicon",
        "x86_64-apple-darwin" => "macOS-Intel",
        _ => "Linux-x86_64",
    };
    let tools = match step {
        Step::Bundle | Step::All if !mac => Some(appimage_tools(desktop)?),
        _ => None,
    };
    let config = config.to_string();
    let tauri = |args: &[&str]| {
        let mut cmd = Command::new("cargo");
        cmd.current_dir(desktop).arg("tauri").args(args);
        cmd.env_remove("TAURI_SIGNING_PRIVATE_KEY");
        cmd.env_remove("TAURI_SIGNING_PRIVATE_KEY_PASSWORD");
        if !apple {
            // A missing secret is an empty variable, which Tauri would take for an identity.
            for name in ["SIGNING_IDENTITY", "API_ISSUER", "API_KEY", "API_KEY_PATH"] {
                cmd.env_remove(format!("APPLE_{name}"));
            }
        }
        if mac {
            cmd.env("MACOSX_DEPLOYMENT_TARGET", "14.0");
        } else if let Some(cache) = &tools {
            cmd.env("XDG_CACHE_HOME", cache);
            cmd.env("LDAI_RUNTIME_FILE", cache.join("tauri/runtime-x86_64"));
        }
        super::run(&mut cmd)
    };
    if step != Step::Bundle {
        tauri(&[
            "build",
            "--no-bundle",
            "--target",
            target,
            "--config",
            &config,
            "--",
            "--locked",
        ])?;
    }
    if step == Step::Compile {
        return Ok(());
    }
    if mac && apple {
        sign_resources(desktop, &identity)?;
    }
    tauri(&[
        "bundle",
        "--target",
        target,
        "--bundles",
        bundles,
        "--config",
        &config,
    ])?;
    let metadata = Command::new("cargo")
        .current_dir(desktop)
        .args(["metadata", "--format-version", "1", "--no-deps", "--locked"])
        .output()?;
    ensure!(
        metadata.status.success(),
        "Could not locate Cargo target directory"
    );
    let info: serde_json::Value = serde_json::from_slice(&metadata.stdout)?;
    let artifacts = Path::new(
        info["target_directory"]
            .as_str()
            .context("missing Cargo target directory")?,
    )
    .join(target)
    .join("release/bundle");
    if mac {
        super::run(
            Command::new("codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(artifacts.join("macos/Square Harness.app")),
        )?;
        if release_tag.is_some() && apple {
            check_gatekeeper(&artifacts.join("macos/Square Harness.app"))?;
        }
    }
    let dist = desktop.join("dist");
    fs::create_dir_all(&dist)?;
    let stage = tempfile::tempdir_in(&dist)?;
    let files = stage.path().join("packages");
    fs::create_dir(&files)?;
    for ext in extensions {
        let dir = artifacts.join(ext.to_ascii_lowercase());
        // Other versions can exist in the Cargo cache. Tauri includes the version in the file name.
        let prefix = format!("Square Harness_{}_", version.semver);
        let mut matches = Vec::new();
        for entry in fs::read_dir(&dir)? {
            let path = entry?.path();
            if path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(&prefix)
                && path.extension().and_then(|s| s.to_str()) == Some(*ext)
            {
                matches.push(path);
            }
        }
        ensure!(
            matches.len() == 1,
            "Expected one {prefix}*.{ext} in {}",
            dir.display()
        );
        let src = &matches[0];
        let name = format!("Square-Harness-{}-{label}.{ext}", version.semver);
        let dst = files.join(&name);
        if *ext == "deb" {
            debian_metadata(src, &dst, &version)?;
        } else {
            fs::copy(src, &dst)?;
        }
        if mac && release_tag.is_some() && apple {
            notarize(&dst)?;
        }
        let hash = super::python::digest(&dst)?;
        fs::write(
            files.join(format!("{name}.sha256")),
            format!("{hash}  {name}\n"),
        )?;
        println!("{name}  {} bytes  {hash}", dst.metadata()?.len());
    }
    if !pubkey.trim().is_empty() {
        let ext = if mac { "app.tar.gz" } else { "AppImage" };
        let name = format!("Square-Harness-{}-{label}.{ext}", version.semver);
        let package = files.join(&name);
        if mac {
            // The updater installs this archive. It holds the app of the disk image, unchanged.
            super::run(
                Command::new("tar")
                    .env("COPYFILE_DISABLE", "1")
                    .arg("-C")
                    .arg(artifacts.join("macos"))
                    .arg("-czf")
                    .arg(&package)
                    .arg("Square Harness.app"),
            )?;
            let hash = super::python::digest(&package)?;
            fs::write(
                files.join(format!("{name}.sha256")),
                format!("{hash}  {name}\n"),
            )?;
        }
        if signing {
            super::run(
                Command::new("cargo")
                    .args(["tauri", "signer", "sign", "--app-version", &version.semver])
                    .arg(&package),
            )?;
            super::feed::verify(&package, &pubkey, &version.semver)?;
            println!("{name}.sig  signature checked");
        }
    }
    super::replace(&files, &dist.join(target))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn candidate_version_for_each_package_manager() {
        let v = parse("v1.1.1rc1").unwrap();
        assert_eq!(v.semver, parse("v1.1.1-rc.1").unwrap().semver);
        assert_eq!(v.debian, "1.1.1~rc1");
        assert_eq!(v.numeric, "1.1.1");
        assert_eq!(v.channel(), "preview");
        assert!(v.order < parse("1.1.1").unwrap().order);
        assert_eq!(parse("desktop-v1.6.0").unwrap().channel(), "stable");
        assert!(parse("1.1.1.post1").is_err());
    }
}
