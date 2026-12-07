use anyhow::{bail, ensure, Context, Result};
use regex::Regex;
use serde_json::json;
use std::fs;
use std::path::Path;
use std::process::Command;

struct Version {
    numeric: String,
    semver: String,
    debian: String,
}

fn parse(s: &str) -> Result<Version> {
    let pattern = Regex::new(
        r"^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-?(a|alpha|b|beta|rc)\.?([0-9]+))?$",
    )?;
    let fields = pattern.captures(s).context("expected X.Y.Z or X.Y.ZrcN")?;
    let numeric = format!("{}.{}.{}", &fields[1], &fields[2], &fields[3]);
    let (semver, debian) = if let Some(pre) = fields.get(4) {
        let label = match pre.as_str() {
            "a" | "alpha" => "alpha",
            "b" | "beta" => "beta",
            _ => "rc",
        };
        let n = fields[5].parse::<u64>()?;
        (
            format!("{numeric}-{label}.{n}"),
            format!("{numeric}~{label}{n}"),
        )
    } else {
        (numeric.clone(), numeric.clone())
    };
    Ok(Version {
        numeric,
        semver,
        debian,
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
        ensure!(
            parse(tag)?.semver == version.semver,
            "tag {tag} differs from package {raw}"
        );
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

pub fn package(desktop: &Path, target: &str) -> Result<()> {
    let release_tag = std::env::var("RELEASE_TAG").ok().filter(|s| !s.is_empty());
    let version = version(desktop, release_tag.as_deref())?;
    let build = std::env::var("GITHUB_RUN_NUMBER")
        .unwrap_or_else(|_| "0".into())
        .parse::<u64>()?;
    let mac = cfg!(target_os = "macos");
    let config = if mac {
        json!({"version":version.numeric,"bundle":{"macOS":{"bundleVersion":format!("{}.{build}",version.numeric),"minimumSystemVersion":"14.0"}}})
    } else {
        json!({"version":version.semver})
    };
    let extensions: &[&str] = if mac { &["dmg"] } else { &["deb", "AppImage"] };
    let bundles = if mac { "app,dmg" } else { "deb,appimage" };
    let label = match target {
        "aarch64-apple-darwin" => "macOS-Apple-silicon",
        "x86_64-apple-darwin" => "macOS-Intel",
        _ => "Linux-x86_64",
    };
    let mut cmd = Command::new("cargo");
    cmd.current_dir(desktop).args([
        "tauri",
        "build",
        "--target",
        target,
        "--bundles",
        bundles,
        "--config",
        &config.to_string(),
        "--",
        "--locked",
    ]);
    if mac {
        cmd.env("MACOSX_DEPLOYMENT_TARGET", "14.0");
    }
    super::run(&mut cmd)?;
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
    }
    let dist = desktop.join("dist");
    fs::create_dir_all(&dist)?;
    let stage = tempfile::tempdir_in(&dist)?;
    let files = stage.path().join("packages");
    fs::create_dir(&files)?;
    for ext in extensions {
        let dir = artifacts.join(ext.to_ascii_lowercase());
        // Other versions can exist in the Cargo cache. Tauri includes the version in the file name.
        let prefix = format!(
            "Square Harness_{}_",
            if mac {
                &version.numeric
            } else {
                &version.semver
            }
        );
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
        let hash = super::python::digest(&dst)?;
        fs::write(
            files.join(format!("{name}.sha256")),
            format!("{hash}  {name}\n"),
        )?;
        println!("{name}  {} bytes  {hash}", dst.metadata()?.len());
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
        assert!(parse("1.1.1.post1").is_err());
    }
}
