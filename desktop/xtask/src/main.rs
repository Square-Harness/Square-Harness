//! Developer entry point for building the target-native desktop distribution.
use anyhow::{bail, ensure, Context, Result};
use std::ffi::CString;
use std::fs::{self, File};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;

mod feed;
mod python;
mod release;
mod sandbox;

fn run(command: &mut Command) -> Result<()> {
    let name = command.get_program().to_string_lossy().into_owned();
    let status = command
        .status()
        .with_context(|| format!("starting {name}"))?;
    ensure!(status.success(), "{name} exited with {status}");
    Ok(())
}

// Rename complete directories on the same filesystem in one operation. An interrupted
// rebuild leaves either the old or the new install at the published path.
fn replace(staged: &Path, installed: &Path) -> Result<()> {
    if !installed.try_exists()? {
        fs::rename(staged, installed)?;
        return Ok(());
    }
    let old = CString::new(staged.as_os_str().as_bytes())?;
    let new = CString::new(installed.as_os_str().as_bytes())?;
    #[cfg(target_os = "linux")]
    let status = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            old.as_ptr(),
            libc::AT_FDCWD,
            new.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    };
    #[cfg(target_os = "macos")]
    let status = unsafe { libc::renamex_np(old.as_ptr(), new.as_ptr(), libc::RENAME_SWAP) };
    if status != 0 {
        return Err(std::io::Error::last_os_error()).context("publishing staged directory");
    }
    Ok(())
}

fn native_target() -> Result<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Ok("x86_64-unknown-linux-gnu"),
        ("macos", "aarch64") => Ok("aarch64-apple-darwin"),
        ("macos", "x86_64") => Ok("x86_64-apple-darwin"),
        _ => bail!("Unsupported desktop build host"),
    }
}

fn notices(desktop: &Path) -> Result<()> {
    let repo = desktop.parent().unwrap();
    let resources = desktop.join("src-tauri/resources");
    let runtime = resources.join("python/lib/python3.12");
    for file in [
        "LICENSE.txt",
        "site-packages/mathagent/gui/static/THIRD-PARTY-NOTICES.txt",
    ] {
        ensure!(
            runtime.join(file).is_file(),
            "Missing Python bundle notice {file}"
        );
    }
    let stage = tempfile::tempdir_in(&resources)?;
    let legal = stage.path().join("legal");
    fs::create_dir(&legal)?;
    fs::copy(repo.join("LICENSE.md"), legal.join("LICENSE.md"))?;
    fs::copy(repo.join("NOTICE"), legal.join("NOTICE.txt"))?;
    // The launcher and the Python Lab sandbox helper are separate programs of the app.
    for (crate_dir, notice) in [
        ("src-tauri", "THIRD-PARTY-RUST.txt"),
        ("sandbox", "THIRD-PARTY-SANDBOX.txt"),
    ] {
        run(Command::new("cargo")
            .current_dir(desktop.join(crate_dir))
            .args([
                "about",
                "generate",
                "--locked",
                "--manifest-path",
                "Cargo.toml",
                "-c",
                "../about.toml",
                "../about.hbs",
                "-o",
            ])
            .arg(legal.join(notice)))?;
    }
    fs::write(legal.join("README.txt"),"Square Harness desktop licences\n\nLICENSE.md and NOTICE.txt cover Square Harness. THIRD-PARTY-RUST.txt lists the launcher's dependencies and THIRD-PARTY-SANDBOX.txt those of the Python Lab sandbox helper (sandbox/sqh-sandbox).\nThe embedded CPython distribution includes lib/python3.12/LICENSE.txt. Python packages, including the numerical and Office libraries, retain their licence texts and native library notices under lib/python3.12/site-packages/. The web interface lists its dependencies in mathagent/gui/static/THIRD-PARTY-NOTICES.txt under that directory.\n")?;
    replace(&legal, &resources.join("legal"))
}

fn main() -> Result<()> {
    let desktop = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf();
    let args: Vec<_> = std::env::args().skip(1).collect();
    let native = native_target()?;
    if args.first().map(String::as_str) == Some("version") {
        return release::print_version(&desktop, &args[1..]);
    }
    let cache = desktop.join(".cache");
    fs::create_dir_all(&cache)?;
    let lock = File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(cache.join("builder.lock"))?;
    lock.lock()?;
    match args.as_slice() {
        [cmd, target] if matches!(cmd.as_str(), "python" | "compile" | "package") => {
            ensure!(target==native, "Build {target} on its native system (host is {native})");
            python::build(&desktop,target)?;
            sandbox::build(&desktop,target)?;
            if cmd!="python" {
                notices(&desktop)?;
                release::package(&desktop,target,if cmd=="compile" {release::Step::Compile} else {release::Step::All})?;
            }
        }
        [cmd, target] if cmd=="bundle" => {
            ensure!(target==native, "Bundle {target} on its native system (host is {native})");
            release::package(&desktop,target,release::Step::Bundle)?;
        }
        [cmd] if cmd=="notices" => notices(&desktop)?,
        [cmd, feed] if cmd=="describe" => print!("{}", feed::describe(Path::new(feed))?),
        [cmd, rest @ ..] if cmd=="feed" => feed::write(rest)?,
        [cmd, feed] if cmd=="verify" => { feed::verify_published(feed)?; }
        [cmd, site] if cmd=="check-site" => {
            feed::render_page(&Path::new(site).join("download.html"), "", "")?;
        }
        [cmd, rest @ ..] if cmd=="promote" => feed::promote(rest)?,
        [cmd] if cmd=="check" => python::check(&desktop.join("src-tauri/resources/python"))?,
        _ => bail!("Usage: cargo xtask python <target> | notices | version [--tag TAG] | package <target> | compile <target> | bundle <target> | feed <version> <assets> <base-url> <notes> <platform>... | describe <feed.json> | verify <feed> | check-site <site> | promote <feed> <site> [--public-beta] | check"),
    }
    Ok(())
}
