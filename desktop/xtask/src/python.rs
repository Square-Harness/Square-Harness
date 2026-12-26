//! Prepare a relocatable CPython runtime using the target's hash-checked wheel set.
use anyhow::{bail, ensure, Context, Result};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::{NamedTempFile, TempDir};
use walkdir::WalkDir;

const RELEASE: &str = "20261124";
const VERSION: &str = "3.12.16";
const LIB: &str = "lib/python3.12";

pub fn archive_hash(target: &str) -> Result<&'static str> {
    Ok(match target {
        "aarch64-apple-darwin" => {
            "9d6d9d0d85feda3f9cb4eb3e048f0fed21ed280feda087927eaa4fbc7124826f"
        }
        "x86_64-apple-darwin" => "6d7ef4efa1adf65f312e6e865040ce03ef8a4bd7e1b45415193295c9ffc0dbdd",
        "x86_64-unknown-linux-gnu" => {
            "7e1adaea26c959d13aa1120be1ae62a1ea1bb52adcb382679fffe9217e22adff"
        }
        _ => bail!("Unsupported target {target}"),
    })
}

pub fn digest(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

pub fn get(cache: &Path, url: &str, hash: &str) -> Result<PathBuf> {
    let name = url.rsplit('/').next().context("missing archive name")?;
    ensure!(
        !name.is_empty() && name != "." && name != "..",
        "Invalid archive name"
    );
    let path = cache.join(name);
    if path.is_file() && digest(&path)? == hash {
        return Ok(path);
    }
    fs::create_dir_all(cache)?;
    let download = NamedTempFile::new_in(cache)?;
    super::run(
        Command::new("curl")
            .args([
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--tlsv1.2",
                "--fail",
                "--location",
                "--silent",
                "--show-error",
                "--retry",
                "3",
                "--output",
            ])
            .arg(download.path())
            .arg(url),
    )?;
    publish_verified(download, &path, hash)?;
    Ok(path)
}

fn publish_verified(download: NamedTempFile, path: &Path, expected: &str) -> Result<()> {
    ensure!(
        digest(download.path())? == expected,
        "SHA-256 mismatch for {}",
        path.display()
    );
    download.persist(path)?;
    Ok(())
}

fn wheels(desktop: &Path, target: &str, dir: &Path, lock: &str) -> Result<PathBuf> {
    let source = fs::read_to_string(desktop.join("locks").join(format!("{lock}.lock")))?;
    let mut requirements = String::new();
    let cache = desktop.join(".cache/wheels");
    fs::create_dir_all(dir)?;
    for line in source
        .lines()
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
    {
        let (name, artifact) = line.split_once(" @ ").context("invalid wheel lock")?;
        let (url, sha) = artifact
            .split_once(" --hash=sha256:")
            .context("missing wheel digest")?;
        ensure!(
            url.starts_with("https://files.pythonhosted.org/") && url.ends_with(".whl"),
            "Invalid wheel URL in {lock}"
        );
        let verified = get(&cache, url, sha).with_context(|| format!("preparing {target}"))?;
        let path = dir.join(verified.file_name().unwrap());
        // Verified entries are immutable. Replacements in the cache use rename.
        fs::hard_link(&verified, &path).or_else(|_| fs::copy(&verified, &path).map(|_| ()))?;
        let wheel = path.file_name().unwrap().to_string_lossy();
        let mut parts = wheel.split('-');
        let dist = parts.next().context("missing distribution")?;
        let version = parts.next().context("missing wheel version")?;
        ensure!(
            dist.replace('_', "-").eq_ignore_ascii_case(name),
            "Wheel name differs from {name}"
        );
        requirements.push_str(&format!("{name}=={version} --hash=sha256:{sha}\n"));
    }
    let req = dir.join("requirements.txt");
    fs::write(&req, requirements)?;
    Ok(req)
}

fn pip(python: &Path) -> Command {
    let mut command = Command::new(python);
    command.args([
        "-I",
        "-m",
        "pip",
        "--isolated",
        "--disable-pip-version-check",
    ]);
    command.env("PIP_CONFIG_FILE", "/dev/null");
    command
}

fn install_wheels(python: &Path, dir: &Path, req: &Path) -> Result<()> {
    super::run(
        pip(python)
            .current_dir(dir)
            .args([
                "install",
                "--no-index",
                "--no-cache-dir",
                "--require-hashes",
                "--only-binary=:all:",
                "--find-links",
                ".",
                "--no-compile",
                "-r",
            ])
            .arg(req),
    )
}

fn remove(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path)?,
        Ok(_) => fs::remove_file(path)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

fn prune(runtime: &Path) -> Result<()> {
    let lib = runtime.join(LIB);
    for p in ["test", "idlelib", "tkinter", "turtledemo", "ensurepip"] {
        remove(&lib.join(p))?;
    }
    for p in ["include", "lib/pkgconfig", "share"] {
        remove(&runtime.join(p))?;
    }
    for (dir, prefixes) in [
        (&lib, &["config-3.12"][..]),
        (&lib.join("lib-dynload"), &["_tkinter"][..]),
        (
            &runtime.join("lib"),
            &[
                "libpython3",
                "libtcl",
                "libtk",
                "tcl",
                "tk",
                "itcl",
                "thread",
            ][..],
        ),
    ] {
        for entry in fs::read_dir(dir)? {
            let item = entry?;
            if prefixes
                .iter()
                .any(|prefix| item.file_name().to_string_lossy().starts_with(prefix))
            {
                remove(&item.path())?;
            }
        }
    }
    for entry in fs::read_dir(runtime.join("bin"))? {
        let item = entry?;
        if item.file_name() != "python3.12" {
            remove(&item.path())?;
        }
    }
    for entry in WalkDir::new(&lib).contents_first(true) {
        let item = entry?;
        if item.file_name() == "__pycache__" {
            remove(item.path())?;
        }
    }
    Ok(())
}

/// Every program and library below a folder. Wheels may include binary extensions without an
/// executable mode.
pub fn mach_o(runtime: &Path) -> Result<Vec<PathBuf>> {
    use std::io::Read;
    let mut found = Vec::new();
    for entry in WalkDir::new(runtime) {
        let entry = entry?;
        if !entry.file_type().is_file() {
            continue;
        }
        let mut magic = [0u8; 4];
        if File::open(entry.path())?.read(&mut magic)? != 4 {
            continue;
        }
        let magic = u32::from_be_bytes(magic);
        if matches!(
            magic,
            0xfeedface
                | 0xcefaedfe
                | 0xfeedfacf
                | 0xcffaedfe
                | 0xcafebabe
                | 0xbebafeca
                | 0xcafebabf
                | 0xbfbafeca
        ) {
            found.push(entry.into_path());
        }
    }
    Ok(found)
}

fn sign(runtime: &Path) -> Result<()> {
    for file in mach_o(runtime)? {
        super::run(
            Command::new("codesign")
                .args(["--force", "--sign", "-", "--timestamp=none"])
                .arg(file),
        )?;
    }
    Ok(())
}

pub fn check(runtime: &Path) -> Result<()> {
    let python = fs::canonicalize(runtime.join("bin/python3.12"))?;
    let scratch = TempDir::new()?;
    let check = r#"import ssl, certifi, defusedxml, docx, mathagent, openpyxl, pypdf, xlsxwriter
import numpy, scipy.linalg, sympy, mpmath, PIL, pandas, sklearn, networkx, skfem
from pathlib import Path
from importlib.resources import files
from matplotlib import pyplot
from importlib.metadata import distribution
for package in ('pypdf','openpyxl','python-docx','xlsxwriter','defusedxml'):
    assert distribution(package).version
import square_desktop, github_read, square_compatible, square_inspection, square_git, square_files
import square_changes, square_journal, square_review, square_events
import square_commit, square_git_status, square_git_view, square_git_write, square_snapshot
assert github_read.schema()['function']['name'] == 'github_read'
assert files('mathagent').joinpath('desktop_launch.json').is_file()
from mathagent.desktop_launch import load as load_desktop_launch
assert load_desktop_launch()['schema_version'] == 1
assert files('mathagent').joinpath('numerics/docker/runner.py').is_file()
assert files('mathagent').joinpath('numerics/local_runner.py').is_file()
assert files('mathagent').joinpath('gui/static/THIRD-PARTY-NOTICES.txt').is_file()
assert round(scipy.linalg.det(numpy.eye(2))) == 1
pyplot.plot([1, 2])
pyplot.savefig('plot.png')
assert Path('plot.png').read_bytes().startswith(b'\x89PNG')
print('Bundled Python imports and plot passed')"#;
    super::run(
        Command::new(&python)
            .current_dir(scratch.path())
            .env("MPLCONFIGDIR", scratch.path().join("mpl"))
            .env("MPLBACKEND", "Agg")
            .args(["-I", "-B", "-c", check]),
    )?;
    super::run(
        Command::new(python)
            .current_dir(scratch.path())
            .args(["-I", "-B", "-m", "mathagent", "--help"])
            .stdout(std::process::Stdio::null()),
    )
}

pub fn build(desktop: &Path, target: &str) -> Result<()> {
    let expected = archive_hash(target)?;
    let archive = format!("cpython-{VERSION}+{RELEASE}-{target}-install_only_stripped.tar.gz");
    let url=format!("https://github.com/astral-sh/python-build-standalone/releases/download/{RELEASE}/{archive}");
    let archive = get(&desktop.join(".cache"), &url, expected)?;
    let resources = desktop.join("src-tauri/resources");
    fs::create_dir_all(&resources)?;
    let stage = TempDir::new_in(&resources)?;
    let runtime = stage.path().join("python");
    let python = runtime.join("bin/python3.12");
    let runtime_wheels = stage.path().join("wheels");
    let runtime_req = wheels(desktop, target, &runtime_wheels, target)?;
    let build_wheels = stage.path().join("build-wheels");
    let build_req = wheels(desktop, target, &build_wheels, "build")?;
    super::run(
        Command::new("tar")
            .args(["-xzf"])
            .arg(archive)
            .arg("-C")
            .arg(stage.path()),
    )?;
    install_wheels(&python, &build_wheels, &build_req)?;
    let repo = desktop.parent().unwrap();
    // Build the project separately so an unpinned project argument never enters a hash-checked install.
    let output = stage.path().join("project");
    super::run(
        pip(&python)
            .current_dir(stage.path())
            .args([
                "wheel",
                "--no-build-isolation",
                "--no-index",
                "--no-deps",
                // Reusing the checkout's build/lib can resurrect older hashed
                // frontend chunks after a rebuild or a branch switch.
                "--config-settings=--global-option=build",
            ])
            .arg(format!(
                "--config-settings=--global-option=--build-base={}",
                stage.path().join("project-build").display()
            ))
            .arg("--wheel-dir")
            .arg(&output)
            .arg(repo),
    )?;
    install_wheels(&python, &runtime_wheels, &runtime_req)?;
    super::run(
        pip(&python)
            .current_dir(stage.path())
            .args([
                "install",
                "--no-index",
                "--no-compile",
                "--no-deps",
                "--find-links",
            ])
            .arg(&output)
            .arg("square-harness"),
    )?;
    super::run(pip(&python).current_dir(stage.path()).arg("check"))?;
    super::run(pip(&python).current_dir(stage.path()).args([
        "uninstall",
        "-y",
        "setuptools",
        "wheel",
        "pip",
    ]))?;
    prune(&runtime)?;
    // The command capability belongs to the desktop bundle, outside the server wheel.
    for module in [
        "square_desktop.py",
        "github_read.py",
        "square_compatible.py",
        "square_inspection.py",
        "square_git.py",
        "square_git_status.py",
        "square_git_write.py",
        "square_commit.py",
        "square_git_view.py",
        "square_files.py",
        "square_changes.py",
        "square_folder.py",
        "square_latex.py",
        "square_journal.py",
        "square_review.py",
        "square_review_state.py",
        "square_snapshot.py",
        "square_events.py",
    ] {
        fs::copy(
            desktop.join("runtime").join(module),
            runtime.join(LIB).join("site-packages").join(module),
        )?;
    }
    // Packaging gives the sources new dates on Linux. These files are valid whatever the date.
    super::run(
        Command::new(&python)
            .args(["-I", "-m", "compileall", "-q", "-j", "1"])
            .args(["--invalidation-mode", "unchecked-hash", "-s"])
            .arg(&runtime)
            .arg(runtime.join(LIB)),
    )?;
    if cfg!(target_os = "macos") {
        sign(&runtime)?;
    }
    let relocated = stage.path().join("relocated");
    fs::rename(&runtime, &relocated)?;
    check(&relocated)?;
    remove(&resources.join("helper"))?;
    super::replace(&relocated, &resources.join("python"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn corrupt_download_preserves_the_previous_cache_entry() {
        let temp = TempDir::new().unwrap();
        let cache = temp.path().join("archive");
        fs::write(&cache, b"previous").unwrap();
        let staged = NamedTempFile::new_in(&temp).unwrap();
        fs::write(staged.path(), b"incomplete").unwrap();
        let expected = digest(&cache).unwrap();
        assert!(publish_verified(staged, &cache, &expected).is_err());
        assert_eq!(fs::read(&cache).unwrap(), b"previous");
    }

    #[test]
    fn numerical_wheels_match_the_docker_lock() {
        let desktop = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let lock =
            fs::read_to_string(desktop.join("../mathagent/numerics/docker/requirements.lock"))
                .unwrap();
        let mut expected = BTreeMap::new();
        let mut current = None;
        for line in lock.lines() {
            if let Some((name, tail)) = line.split_once("==") {
                let ver = tail.split_whitespace().next().unwrap();
                current = Some(name);
                expected.insert(name, (ver, Vec::new()));
            } else if let Some(sha) = line.trim().strip_prefix("--hash=sha256:") {
                expected
                    .get_mut(current.unwrap())
                    .unwrap()
                    .1
                    .push(sha.split_whitespace().next().unwrap());
            }
        }
        assert!(!expected.is_empty());
        for target in [
            "x86_64-unknown-linux-gnu",
            "x86_64-apple-darwin",
            "aarch64-apple-darwin",
        ] {
            let input =
                fs::read_to_string(desktop.join("locks").join(format!("{target}.lock"))).unwrap();
            let wheels: BTreeMap<_, _> = input
                .lines()
                .filter_map(|line| line.split_once(" @ "))
                .collect();
            for (name, (version, hashes)) in &expected {
                let (url, sha) = wheels[name].split_once(" --hash=sha256:").unwrap();
                assert_eq!(
                    url.rsplit('/').next().unwrap().split('-').nth(1),
                    Some(*version),
                    "{target} {name}"
                );
                assert!(hashes.contains(&sha), "{target} {name}");
            }
        }
    }
}
