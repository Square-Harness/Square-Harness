//! Optional LaTeX: a pinned TinyTeX-1 in `<app data>/tinytex`, prepared after explicit opt-in.
//!
//! - The archive is pinned by release and SHA-256 per platform, downloaded over HTTPS with the
//!   app's trust roots (SSL_CERT_FILE or the bundled certifi file), and kept in
//!   `<app data>/downloads` until the tree is ready, so a retry does not download it again.
//! - It is unpacked into `<app data>/tinytex.staging` with every entry checked (one top folder,
//!   no absolute or `..` paths, symbolic links that stay inside the tree, no other special files).
//! - The seed packages are installed with tlmgr, then the new tree replaces the old one
//!   (`tinytex` → `tinytex.old`, staging → `tinytex`) and a test document is compiled in place.
//!   Only then is `.square-ready` written and the old tree removed. A failure, or an interruption
//!   at any step, leaves the last working tree in use; the next start completes or undoes the swap.
//! - `<app data>/tinytex.lock` serializes installers: this one and the harness's missing-package
//!   installer (mathagent/texlive.py), which takes the same lock.
//! - Only opted-in profiles get `tinytex/bin/<platform>` first on PATH, in `SQUARE_TEX_BIN`,
//!   and `SQUARE_TEX_AUTOINSTALL=1`. PATH is looked up at each compile,
//!   so a tree that becomes ready while the harness runs is used from its next compile.
use crate::logfile::Log;
use crate::settings::Paths;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const RELEASE: &str = "v2026.12.04";
const DOWNLOADS: &str = "https://github.com/rstudio/tinytex-releases/releases/download";
/// The packages the harness's documents use (article, Beamer, TikZ figures, biblatex), installed
/// before the tree is marked ready; anything else is installed on first use by the harness.
pub const SEED: &[&str] = &[
    "babel-english",
    "babel-french",
    "hyphen-french",
    "beamer",
    "standalone",
    "biblatex",
    "biber",
    "mathtools",
    "enumitem",
    "needspace",
    "listings",
    "ulem",
    "bbm-macros",
    "bbm",
    "tikz-cd",
    "cleveref",
];
const MAX_ARCHIVE_BYTES: u64 = 400 * 1024 * 1024;
const TLMGR_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const PROBE_TIMEOUT: Duration = Duration::from_secs(180);
const PROBE: &str =
    "\\documentclass{article}\n\\usepackage[T1]{fontenc}\\usepackage[english]{babel}\n\
\\usepackage{amsmath,amssymb,mathtools,hyperref,cleveref}\n\\begin{document}\n\
\\section{Test}\\label{s}See \\cref{s}: $\\int_0^1 x\\,\\mathrm{d}x=\\tfrac12$.\n\\end{document}\n";

pub struct Pin {
    pub asset: &'static str,
    pub sha256: &'static str,
    /// The folder of the binaries under `bin/`.
    pub platform: &'static str,
}

#[allow(unreachable_code)]
pub fn pin() -> Option<Pin> {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return Some(Pin {
        asset: "TinyTeX-1-linux-x86_64-v2026.12.04.tar.xz",
        sha256: "13d4d59352f1a16c93bc982ac5c6d23f4b6b8f3c9b3f6399d7a75f28c0ead03f",
        platform: "x86_64-linux",
    });
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    return Some(Pin {
        asset: "TinyTeX-1-linux-arm64-v2026.12.04.tar.xz",
        sha256: "ab5174fd70b58286c20861129026f9de0943fdc04705b6db9d18018e4e7e313a",
        platform: "aarch64-linux",
    });
    #[cfg(target_os = "macos")]
    return Some(Pin {
        asset: "TinyTeX-1-darwin-v2026.12.04.tar.xz",
        sha256: "e2e921e6f5af4a49ff326c7082f82657228dda3fe6294187ee0177b88824b268",
        platform: "universal-darwin",
    });
    None
}

/// Whether the harness uses the app's TinyTeX or the LaTeX already on the computer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Choice {
    Managed,
    #[default]
    System,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Status {
    /// Use the system LaTeX if available. No TinyTeX downloads.
    System,
    /// Not prepared yet, and no preparation running.
    Missing,
    Preparing {
        step: String,
        percent: Option<u8>,
    },
    Ready {
        release: String,
        megabytes: u64,
    },
    Failed {
        reason: String,
    },
}

#[derive(Serialize, Deserialize)]
struct Marker {
    release: String,
    packages: Vec<String>,
    bytes: u64,
}

pub fn root(paths: &Paths) -> PathBuf {
    paths.data.join("tinytex")
}
fn staging(paths: &Paths) -> PathBuf {
    paths.data.join("tinytex.staging")
}
fn old(paths: &Paths) -> PathBuf {
    paths.data.join("tinytex.old")
}
fn lock_path(paths: &Paths) -> PathBuf {
    paths.data.join("tinytex.lock")
}
fn downloads(paths: &Paths) -> PathBuf {
    paths.data.join("downloads")
}

/// The folder to put first on the harness's PATH (it may not exist yet).
pub fn bin_dir(paths: &Paths) -> Option<PathBuf> {
    pin().map(|pin| root(paths).join("bin").join(pin.platform))
}

fn read_marker(tree: &Path) -> Option<Marker> {
    serde_json::from_slice(&fs::read(tree.join(".square-ready")).ok()?).ok()
}

/// A marker can outlive a removed executable or a broken link.
fn ready_marker(paths: &Paths) -> Option<Marker> {
    let marker = read_marker(&root(paths))?;
    let bin = bin_dir(paths)?;
    for tool in ["latexmk", "pdflatex", "tlmgr", "kpsewhich"] {
        let meta = fs::metadata(bin.join(tool)).ok()?;
        if !meta.is_file() || meta.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(marker)
}

/// The state on disk, without preparing anything.
pub fn status(paths: &Paths, choice: Choice) -> Status {
    if choice == Choice::System {
        return Status::System;
    }
    match ready_marker(paths) {
        Some(marker) => Status::Ready {
            release: marker.release,
            megabytes: marker.bytes / 1_000_000,
        },
        None => Status::Missing,
    }
}

/// Whether the ready tree is the pinned release (else a preparation should run).
pub fn current(paths: &Paths) -> bool {
    ready_marker(paths).is_some_and(|marker| marker.release == RELEASE)
}

/// The installation lock, shared with mathagent/texlive.py (`<tree>.lock`).
struct Lock {
    _file: fs::File,
}

impl Lock {
    fn take(paths: &Paths, cancel: &AtomicBool) -> Result<Lock, String> {
        let file = fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(lock_path(paths))
            .map_err(|e| format!("Cannot open the LaTeX installation lock: {e}"))?;
        loop {
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
                return Ok(Lock { _file: file });
            }
            if cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

const CANCELLED: &str = "LaTeX preparation was interrupted.";

/// Shared progress, read by the launcher pages and the menu.
pub struct Progress {
    pub status: Mutex<Status>,
    pub running: AtomicBool,
    pub cancel: Arc<AtomicBool>,
}

impl Progress {
    pub fn new(initial: Status) -> Progress {
        Progress {
            status: Mutex::new(initial),
            running: AtomicBool::new(false),
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    fn set(&self, step: &str, percent: Option<u8>) {
        *self.status.lock().unwrap() = Status::Preparing {
            step: step.into(),
            percent,
        };
    }
}

pub struct Inputs {
    pub paths: Paths,
    /// An explicit reinstall also replaces a current tree.
    pub force: bool,
    /// PEM file of trust roots for the downloads (the app's CA setting, else certifi).
    pub trust: Option<PathBuf>,
    /// The login PATH, resolved in the background (tlmgr and latexmk are Perl scripts: `perl`
    /// must be found on it).
    pub path_env: Arc<OnceLock<String>>,
    pub log: Arc<Log>,
}

/// Prepare the pinned TinyTeX unless it is ready, in a background thread. A request while one runs is ignored.
pub fn spawn(inputs: Inputs, progress: Arc<Progress>) {
    if progress.running.swap(true, Ordering::SeqCst) {
        return;
    }
    progress.cancel.store(false, Ordering::SeqCst);
    progress.set("Preparing LaTeX", None);
    let thread = std::thread::Builder::new().name("tinytex".into());
    let shared = Arc::clone(&progress);
    let started = thread.spawn(move || {
        let outcome = prepare(&inputs, &shared);
        let status = match outcome {
            Ok(()) => status(&inputs.paths, Choice::Managed),
            Err(reason) => {
                inputs
                    .log
                    .line(&format!("LaTeX preparation failed: {reason}"));
                Status::Failed { reason }
            }
        };
        *shared.status.lock().unwrap() = status;
        shared.running.store(false, Ordering::SeqCst);
    });
    if let Err(error) = started {
        *progress.status.lock().unwrap() = Status::Failed {
            reason: format!("Cannot start LaTeX preparation: {error}"),
        };
        progress.running.store(false, Ordering::SeqCst);
    }
}

fn prepare(inputs: &Inputs, progress: &Progress) -> Result<(), String> {
    let paths = &inputs.paths;
    let cancel = &progress.cancel;
    let path_env = inputs
        .path_env
        .get_or_init(crate::shellpath::resolve)
        .clone();
    let pin = pin().ok_or("This platform has no TinyTeX build pinned in the app.")?;
    progress.set("Waiting for another LaTeX installation to finish", None);
    let _lock = Lock::take(paths, cancel)?;
    check_cancel(cancel)?;
    recover(paths);
    if !inputs.force && current(paths) {
        return Ok(());
    }
    inputs
        .log
        .line(&format!("Preparing LaTeX (TinyTeX {RELEASE})"));
    let archive = download(inputs, &pin, progress)?;
    check_cancel(cancel)?;
    let staged = staging(paths);
    remove_tree(&staged)?;
    progress.set("Unpacking LaTeX", Some(0));
    let top = unpack(&archive, &staged, progress, cancel)?;
    let tree = staged.join(&top);
    let bin = tree.join("bin").join(pin.platform);
    if !bin.join("tlmgr").exists() || !bin.join("latexmk").exists() {
        return Err(format!(
            "The TinyTeX archive has no {}/tlmgr and latexmk.",
            pin.platform
        ));
    }
    let perl = find_on(&path_env, "perl").ok_or(
        "LaTeX needs Perl, which is not installed on this computer. On Ubuntu or Debian: sudo apt install perl. Then choose Reinstall TinyTeX.",
    )?;
    inputs.log.line(&format!("Using {}", perl.display()));
    check_cancel(cancel)?;
    progress.set(
        "Installing the LaTeX packages for documents and slides",
        None,
    );
    install_seed(inputs, &path_env, &bin, cancel)?;
    check_cancel(cancel)?;
    progress.set("Checking LaTeX with a test document", None);
    let live = root(paths);
    let previous = old(paths);
    remove_tree(&previous)?;
    let had_live = live.exists();
    if had_live {
        fs::rename(&live, &previous).map_err(|e| format!("Cannot set the old LaTeX aside: {e}"))?;
    }
    if let Err(e) = fs::rename(&tree, &live) {
        if had_live {
            let _ = fs::rename(&previous, &live);
        }
        return Err(format!("Cannot move the new LaTeX into place: {e}"));
    }
    let live_bin = live.join("bin").join(pin.platform);
    if let Err(reason) = probe(&live_bin, &path_env, cancel) {
        // Undo: keep the new tree aside for the log, put the last working one back.
        let _ = fs::rename(&live, staged.join("failed"));
        if had_live {
            let _ = fs::rename(&previous, &live);
        }
        return Err(reason);
    }
    let marker = Marker {
        release: RELEASE.into(),
        packages: SEED.iter().map(|p| p.to_string()).collect(),
        bytes: tree_bytes(&live),
    };
    fs::write(
        live.join(".square-ready"),
        serde_json::to_vec_pretty(&marker).expect("marker serialises"),
    )
    .map_err(|e| format!("Cannot mark LaTeX as ready: {e}"))?;
    let _ = remove_tree(&previous);
    let _ = remove_tree(&staged);
    let _ = fs::remove_file(&archive);
    inputs.log.line(&format!(
        "LaTeX is ready (TinyTeX {RELEASE}, {} MB)",
        marker.bytes / 1_000_000
    ));
    Ok(())
}

/// Finish or undo a replacement interrupted between its two renames or before its marker.
fn recover(paths: &Paths) {
    let live = root(paths);
    let previous = old(paths);
    if !previous.exists() {
        return;
    }
    if read_marker(&live).is_some() {
        let _ = remove_tree(&previous);
    } else {
        if live.exists() {
            let _ = remove_tree(&live);
        }
        let _ = fs::rename(&previous, &live);
    }
}

fn check_cancel(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        Err(CANCELLED.into())
    } else {
        Ok(())
    }
}

fn remove_tree(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(_) => Ok(()),
        Ok(meta) if meta.is_dir() => {
            fs::remove_dir_all(path).map_err(|e| format!("Cannot remove {}: {e}", path.display()))
        }
        Ok(_) => {
            fs::remove_file(path).map_err(|e| format!("Cannot remove {}: {e}", path.display()))
        }
    }
}

pub(crate) fn find_on(path_env: &str, name: &str) -> Option<PathBuf> {
    path_env
        .split(':')
        .filter(|dir| !dir.is_empty())
        .map(|dir| Path::new(dir).join(name))
        .find(|candidate| {
            candidate.is_file()
                && std::ffi::CString::new(candidate.as_os_str().as_encoded_bytes())
                    .is_ok_and(|path| unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 })
        })
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn agent(trust: Option<&Path>) -> Result<ureq::Agent, String> {
    use ureq::tls::{parse_pem, PemItem, RootCerts, TlsConfig};
    let roots = match trust {
        Some(file) => {
            let pem = fs::read(file)
                .map_err(|e| format!("Cannot read the certificate file {}: {e}", file.display()))?;
            let certs: Vec<_> = parse_pem(&pem)
                .filter_map(|item| match item {
                    Ok(PemItem::Certificate(cert)) => Some(cert),
                    _ => None,
                })
                .collect();
            if certs.is_empty() {
                return Err(format!("No certificate found in {}.", file.display()));
            }
            RootCerts::Specific(Arc::new(certs))
        }
        None => {
            return Err(
                "No trust roots for the LaTeX download (the bundled certifi file is missing)."
                    .into(),
            )
        }
    };
    // ring: no C toolchain beyond cc, and no post-quantum key exchange needed for a pinned,
    // hash-checked download.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls = TlsConfig::builder()
        .root_certs(roots)
        .unversioned_rustls_crypto_provider(provider)
        .build();
    Ok(ureq::Agent::config_builder()
        .tls_config(tls)
        .https_only(true)
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_recv_response(Some(Duration::from_secs(60)))
        .build()
        .new_agent())
}

/// The verified archive in `<app data>/downloads`, downloaded unless a verified copy is there.
fn download(inputs: &Inputs, pin: &Pin, progress: &Progress) -> Result<PathBuf, String> {
    let folder = downloads(&inputs.paths);
    fs::create_dir_all(&folder).map_err(|e| format!("Cannot create {}: {e}", folder.display()))?;
    let path = folder.join(pin.asset);
    if path.is_file() && sha256_file(&path).ok().as_deref() == Some(pin.sha256) {
        return Ok(path);
    }
    let _ = fs::remove_file(&path);
    let partial = folder.join(format!("{}.partial", pin.asset));
    let url = format!("{DOWNLOADS}/{RELEASE}/{}", pin.asset);
    progress.set("Downloading LaTeX (one time)", Some(0));
    let result = fetch(inputs.trust.as_deref(), &url, &partial, pin, progress);
    if let Err(reason) = result {
        let _ = fs::remove_file(&partial);
        return Err(reason);
    }
    fs::rename(&partial, &path).map_err(|e| format!("Cannot keep the LaTeX download: {e}"))?;
    Ok(path)
}

fn fetch(
    trust: Option<&Path>,
    url: &str,
    partial: &Path,
    pin: &Pin,
    progress: &Progress,
) -> Result<(), String> {
    check_cancel(&progress.cancel)?;
    let response = agent(trust)?.get(url).call().map_err(|e| {
        format!("Cannot download LaTeX ({e}). Check the network; on a network that inspects secure connections, start Square with SSL_CERT_FILE set to its CA certificate.")
    })?;
    let total = response
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    let mut body = response
        .into_body()
        .into_with_config()
        .limit(MAX_ARCHIVE_BYTES)
        .reader();
    let mut file =
        fs::File::create(partial).map_err(|e| format!("Cannot write the download: {e}"))?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut received = 0u64;
    loop {
        check_cancel(&progress.cancel)?;
        let n = body.read(&mut buffer).map_err(|e| {
            format!("The LaTeX download stopped ({e}). It resumes from the start at the next try.")
        })?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
        file.write_all(&buffer[..n])
            .map_err(|e| format!("Cannot write the download: {e}"))?;
        received += n as u64;
        let percent = total.map(|t| ((received * 100) / t.max(1)).min(100) as u8);
        progress.set("Downloading LaTeX (one time)", percent);
    }
    file.sync_all()
        .map_err(|e| format!("Cannot write the download: {e}"))?;
    if format!("{:x}", hash.finalize()) != pin.sha256 {
        return Err("The LaTeX download is damaged (its SHA-256 does not match the pinned one). Try again later.".into());
    }
    Ok(())
}

/// Lexically resolve a symbolic link target against the link's folder; None if it leaves the tree.
fn inside(link: &Path, target: &Path) -> bool {
    if target.is_absolute() {
        return false;
    }
    let mut depth: i64 = 0;
    let parent = link.parent().unwrap_or(Path::new(""));
    for component in parent.components().chain(target.components()) {
        match component {
            Component::Normal(_) => depth += 1,
            Component::ParentDir => {
                depth -= 1;
                if depth < 1 {
                    // Depth 0 would be the staging folder itself, above the single top folder.
                    return false;
                }
            }
            Component::CurDir => {}
            _ => return false,
        }
    }
    true
}

struct Counting<R> {
    inner: R,
    read: Arc<AtomicU64>,
}

impl<R: Read> Read for Counting<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// Unpack a checked `.tar.xz` into `dest` (created); returns its single top folder.
fn unpack(
    archive: &Path,
    dest: &Path,
    progress: &Progress,
    cancel: &AtomicBool,
) -> Result<PathBuf, String> {
    let total = fs::metadata(archive).map(|m| m.len()).unwrap_or(1).max(1);
    let file =
        fs::File::open(archive).map_err(|e| format!("Cannot open the LaTeX archive: {e}"))?;
    let read = Arc::new(AtomicU64::new(0));
    let counting = Counting {
        inner: std::io::BufReader::new(file),
        read: Arc::clone(&read),
    };
    let xz = lzma_rust2::XzReader::new(counting, true);
    let mut tar = tar::Archive::new(xz);
    tar.set_preserve_permissions(true);
    tar.set_preserve_mtime(true);
    tar.set_overwrite(false);
    fs::create_dir_all(dest).map_err(|e| format!("Cannot create {}: {e}", dest.display()))?;
    let mut top: Option<PathBuf> = None;
    let mut last = Instant::now();
    let entries = tar
        .entries()
        .map_err(|e| format!("The LaTeX archive cannot be read: {e}"))?;
    for entry in entries {
        check_cancel(cancel)?;
        let mut entry = entry.map_err(|e| format!("The LaTeX archive cannot be read: {e}"))?;
        let path = entry
            .path()
            .map_err(|e| format!("The LaTeX archive has an unreadable name: {e}"))?
            .into_owned();
        let mut parts = path.components();
        let first = match parts.next() {
            Some(Component::Normal(name)) => PathBuf::from(name),
            _ => {
                return Err(format!(
                    "The LaTeX archive has an unsafe entry: {}",
                    path.display()
                ))
            }
        };
        if path
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        {
            return Err(format!(
                "The LaTeX archive has an unsafe entry: {}",
                path.display()
            ));
        }
        match &top {
            None => top = Some(first),
            Some(existing) if *existing == first => {}
            Some(_) => return Err("The LaTeX archive has more than one top folder.".into()),
        }
        let kind = entry.header().entry_type();
        if kind.is_symlink() {
            let target = entry
                .link_name()
                .map_err(|e| format!("The LaTeX archive has an unreadable link: {e}"))?
                .ok_or("The LaTeX archive has a link without a target.")?;
            if !inside(&path, &target) {
                return Err(format!(
                    "The LaTeX archive has a link that leaves its folder: {}",
                    path.display()
                ));
            }
        } else if !(kind.is_file() || kind.is_dir()) {
            return Err(format!(
                "The LaTeX archive has an unexpected special file: {}",
                path.display()
            ));
        }
        let unpacked = entry
            .unpack_in(dest)
            .map_err(|e| format!("Cannot unpack {}: {e}", path.display()))?;
        if !unpacked {
            return Err(format!(
                "The LaTeX archive has an unsafe entry: {}",
                path.display()
            ));
        }
        if last.elapsed() > Duration::from_millis(250) {
            let read = read.load(Ordering::Relaxed);
            progress.set(
                "Unpacking LaTeX",
                Some(((read * 100) / total).min(100) as u8),
            );
            last = Instant::now();
        }
    }
    top.ok_or_else(|| "The LaTeX archive is empty.".into())
}

/// Run a command of the tree (tlmgr, latexmk) with the tree first on PATH, its output to the log.
fn run(
    command: &mut Command,
    bin: &Path,
    path_env: &str,
    timeout: Duration,
    cancel: &AtomicBool,
    log: Option<&Log>,
) -> Result<(bool, String), String> {
    check_cancel(cancel)?;
    command
        .env("PATH", format!("{}:{path_env}", bin.display()))
        .env_remove("TEXMFHOME")
        .env_remove("TEXINPUTS")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            #[cfg(target_os = "linux")]
            {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            }
            Ok(())
        });
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("Cannot run {:?}: {e}", command.get_program()))?;
    let pid = child.id() as i32;
    let collected = Arc::new(Mutex::new(String::new()));
    let mut readers = Vec::new();
    for stream in [
        child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        let collected = Arc::clone(&collected);
        readers.push(std::thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                let mut text = collected.lock().unwrap();
                if text.len() < 200_000 {
                    text.push_str(&line);
                    text.push('\n');
                }
            }
        }));
    }
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if cancel.load(Ordering::Relaxed) || started.elapsed() > timeout {
                    unsafe { libc::kill(-pid, libc::SIGTERM) };
                    std::thread::sleep(Duration::from_secs(2));
                    unsafe { libc::kill(-pid, libc::SIGKILL) };
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) => return Err(format!("Cannot wait for {:?}: {e}", command.get_program())),
        }
    };
    for reader in readers {
        let _ = reader.join();
    }
    let output = std::mem::take(&mut *collected.lock().unwrap());
    if let Some(log) = log {
        for line in output.lines().filter(|l| !l.trim().is_empty()).take(400) {
            log.line(&format!("LaTeX setup: {line}"));
        }
    }
    match status {
        None if cancel.load(Ordering::Relaxed) => Err(CANCELLED.into()),
        None => Err(format!(
            "{:?} did not finish within {} minutes.",
            command.get_program(),
            timeout.as_secs() / 60
        )),
        Some(status) => Ok((status.success(), output)),
    }
}

fn tlmgr(bin: &Path, args: &[&str], trust: Option<&Path>) -> Command {
    let mut command = Command::new(bin.join("tlmgr"));
    command.args(args);
    if let Some(file) = trust {
        command.env("SSL_CERT_FILE", file);
    }
    command
}

/// The TeX Live year of the tree (`tlmgr --version`: "TeX Live (...) version 2026").
fn texlive_year(bin: &Path, path_env: &str, cancel: &AtomicBool) -> Option<String> {
    let (_, output) = run(
        &mut tlmgr(bin, &["--version"], None),
        bin,
        path_env,
        Duration::from_secs(60),
        cancel,
        None,
    )
    .ok()?;
    output
        .lines()
        .find_map(|line| {
            line.trim()
                .strip_prefix("TeX Live (https://tug.org/texlive) version ")
        })
        .map(|year| year.trim().to_string())
}

fn install_seed(
    inputs: &Inputs,
    path_env: &str,
    bin: &Path,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let log = Some(inputs.log.as_ref());
    let trust = inputs.trust.as_deref();
    let mut args = vec!["install"];
    args.extend_from_slice(SEED);
    let (ok, output) = run(
        &mut tlmgr(bin, &args, trust),
        bin,
        path_env,
        TLMGR_TIMEOUT,
        cancel,
        log,
    )?;
    if ok {
        return Ok(());
    }
    if output.contains("update --self") {
        let (updated, _) = run(
            &mut tlmgr(bin, &["update", "--self"], trust),
            bin,
            path_env,
            TLMGR_TIMEOUT,
            cancel,
            log,
        )?;
        if updated
            && run(
                &mut tlmgr(bin, &args, trust),
                bin,
                path_env,
                TLMGR_TIMEOUT,
                cancel,
                log,
            )?
            .0
        {
            return Ok(());
        }
    }
    // After TeX Live's yearly change, an older tree is refused by the current repository: use
    // that year's frozen archive.
    if output.contains("older than") || output.contains("cannot be used") {
        if let Some(year) = texlive_year(bin, path_env, cancel) {
            let frozen = format!(
                "https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/{year}/tlnet-final"
            );
            inputs
                .log
                .line(&format!("Using the frozen TeX Live {year} repository"));
            let (set, _) = run(
                &mut tlmgr(bin, &["option", "repository", &frozen], trust),
                bin,
                path_env,
                Duration::from_secs(120),
                cancel,
                log,
            )?;
            if set
                && run(
                    &mut tlmgr(bin, &args, trust),
                    bin,
                    path_env,
                    TLMGR_TIMEOUT,
                    cancel,
                    log,
                )?
                .0
            {
                return Ok(());
            }
        }
    }
    Err(format!(
        "Installing the LaTeX packages failed ({}). Check the network, then choose Reinstall TinyTeX.",
        tlmgr_reason(&output)
    ))
}

/// The reason of a failed tlmgr run, in a few words.
fn tlmgr_reason(output: &str) -> String {
    const OFFLINE: &[&str] = &[
        "Unable to download",
        "download_file failed",
        "not downloaded",
        "Cannot load TeX Live database",
        "could not get texlive.tlpdb",
    ];
    if OFFLINE.iter().any(|sign| output.contains(sign)) {
        return "the TeX Live package server could not be reached".into();
    }
    output
        .lines()
        .map(str::trim)
        .find(|line| line.starts_with("tlmgr") && line.to_lowercase().contains("error"))
        .or_else(|| {
            output
                .lines()
                .map(str::trim)
                .rev()
                .find(|line| !line.is_empty())
        })
        .unwrap_or("no detail")
        .chars()
        .take(300)
        .collect()
}

/// Compile a small document with the tree in place; Ok when it makes a PDF.
fn probe(bin: &Path, path_env: &str, cancel: &AtomicBool) -> Result<(), String> {
    let folder = tempfile::Builder::new()
        .prefix("square-tex-probe-")
        .tempdir()
        .map_err(|e| format!("Cannot create a folder for the LaTeX check: {e}"))?;
    fs::write(folder.path().join("probe.tex"), PROBE)
        .map_err(|e| format!("Cannot write the LaTeX check: {e}"))?;
    let mut command = Command::new(bin.join("latexmk"));
    command
        .args([
            "-norc",
            "-pdf",
            "-interaction=nonstopmode",
            "-halt-on-error",
            "probe.tex",
        ])
        .current_dir(folder.path());
    let (ok, output) = run(&mut command, bin, path_env, PROBE_TIMEOUT, cancel, None)?;
    let pdf = folder.path().join("probe.pdf");
    if ok && fs::metadata(&pdf).is_ok_and(|m| m.len() > 0) {
        return Ok(());
    }
    let detail = output
        .lines()
        .find(|line| line.starts_with('!'))
        .unwrap_or("no PDF was made")
        .to_string();
    Err(format!(
        "The new LaTeX could not compile a test document ({detail})."
    ))
}

fn tree_bytes(path: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(entry.path());
            } else {
                total += meta.len();
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn paths(dir: &TempDir) -> Paths {
        Paths {
            data: dir.path().to_path_buf(),
            python: dir.path().join("python"),
        }
    }

    /// A .tar.xz of (name, kind, link target) entries; names are written raw, unchecked.
    fn archive(dir: &Path, entries: &[(&str, tar::EntryType, &str)]) -> PathBuf {
        let mut builder = tar::Builder::new(Vec::new());
        for (name, kind, target) in entries {
            let mut header = tar::Header::new_old();
            header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
            header.set_entry_type(*kind);
            header.set_mode(if kind.is_dir() { 0o755 } else { 0o644 });
            if !target.is_empty() {
                header.as_old_mut().linkname[..target.len()].copy_from_slice(target.as_bytes());
            }
            let body: &[u8] = if kind.is_file() { b"data" } else { b"" };
            header.set_size(body.len() as u64);
            header.set_cksum();
            builder.append(&header, body).unwrap();
        }
        let tar_bytes = builder.into_inner().unwrap();
        let path = dir.join("test.tar.xz");
        let mut xz = lzma_rust2::XzWriter::new(
            fs::File::create(&path).unwrap(),
            lzma_rust2::XzOptions::default(),
        )
        .unwrap();
        xz.write_all(&tar_bytes).unwrap();
        xz.finish().unwrap();
        path
    }

    fn unpack_entries(entries: &[(&str, tar::EntryType, &str)]) -> Result<PathBuf, String> {
        let dir = TempDir::new().unwrap();
        let file = archive(dir.path(), entries);
        let progress = Progress::new(Status::Missing);
        unpack(
            &file,
            &dir.path().join("out"),
            &progress,
            &AtomicBool::new(false),
        )
    }

    #[test]
    fn unpacks_one_top_folder_with_inner_links() {
        use tar::EntryType::{Directory, Regular, Symlink};
        let top = unpack_entries(&[
            (".TinyTeX/", Directory, ""),
            (".TinyTeX/bin/", Directory, ""),
            (".TinyTeX/scripts/", Directory, ""),
            (".TinyTeX/scripts/tool.pl", Regular, ""),
            (".TinyTeX/bin/tool", Symlink, "../scripts/tool.pl"),
        ])
        .unwrap();
        assert_eq!(top, PathBuf::from(".TinyTeX"));
    }

    #[test]
    fn refuses_unsafe_archives() {
        use tar::EntryType::{Directory, Link, Regular, Symlink};
        let cases: &[&[(&str, tar::EntryType, &str)]] = &[
            &[("top/", Directory, ""), ("top/../escape", Regular, "")],
            &[("/abs/file", Regular, "")],
            &[
                ("top/", Directory, ""),
                ("top/link", Symlink, "../../outside"),
            ],
            &[
                ("top/", Directory, ""),
                ("top/link", Symlink, "/etc/passwd"),
            ],
            &[("top/", Directory, ""), ("top/hard", Link, "top/x")],
            &[("top/a", Regular, ""), ("other/b", Regular, "")],
        ];
        for entries in cases {
            assert!(unpack_entries(entries).is_err(), "accepted {entries:?}");
        }
    }

    #[test]
    fn recover_restores_the_last_working_tree() {
        let dir = TempDir::new().unwrap();
        let paths = paths(&dir);
        // Interrupted after setting the old tree aside, before the new one was marked ready.
        fs::create_dir_all(old(&paths)).unwrap();
        fs::write(
            old(&paths).join(".square-ready"),
            br#"{"release":"v1","packages":[],"bytes":5}"#,
        )
        .unwrap();
        fs::create_dir_all(root(&paths)).unwrap();
        recover(&paths);
        assert!(!old(&paths).exists());
        assert!(read_marker(&root(&paths)).is_some_and(|m| m.release == "v1"));
        assert!(!current(&paths));

        // Interrupted after the new tree was marked ready: the old one is only removed.
        fs::create_dir_all(old(&paths)).unwrap();
        recover(&paths);
        assert!(!old(&paths).exists());
        assert!(root(&paths).join(".square-ready").is_file());
    }

    #[test]
    fn the_installation_lock_is_exclusive_and_cancellable() {
        let dir = TempDir::new().unwrap();
        let paths = paths(&dir);
        let held = Lock::take(&paths, &AtomicBool::new(false)).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let waiter = {
            let paths = paths.clone();
            let cancel = Arc::clone(&cancel);
            std::thread::spawn(move || Lock::take(&paths, &cancel).map(|_| ()))
        };
        std::thread::sleep(Duration::from_millis(400));
        cancel.store(true, Ordering::SeqCst);
        assert_eq!(waiter.join().unwrap(), Err(CANCELLED.to_string()));
        drop(held);
        assert!(Lock::take(&paths, &AtomicBool::new(false)).is_ok());
    }

    /// Downloads, checks and installs the pinned TinyTeX for real (network, about 60 MB, 1 minute):
    /// `TINYTEX_TEST_CERTS=<certifi cacert.pem> cargo test -p square-harness-desktop -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn prepares_the_pinned_tinytex() {
        let dir = TempDir::new().unwrap();
        let paths = paths(&dir);
        let inputs = Inputs {
            paths: paths.clone(),
            force: false,
            trust: std::env::var_os("TINYTEX_TEST_CERTS").map(PathBuf::from),
            path_env: Arc::new(OnceLock::from(std::env::var("PATH").unwrap())),
            log: Arc::new(Log::new(dir.path().join("log.txt"))),
        };
        let progress = Progress::new(Status::Missing);
        prepare(&inputs, &progress).unwrap();
        assert!(current(&paths));
        assert!(bin_dir(&paths).unwrap().join("biber").exists());
        assert!(!staging(&paths).exists() && !old(&paths).exists());
        assert!(!downloads(&paths).join(pin().unwrap().asset).exists());
        // A second preparation has nothing to do.
        prepare(&inputs, &progress).unwrap();
    }

    /// Interruptions, a failed upgrade and offline starts, against the real archive and repository:
    /// `TINYTEX_TEST_CERTS=<certifi cacert.pem> cargo test -p square-harness-desktop -- --ignored --nocapture --test-threads 1`
    #[test]
    #[ignore]
    fn interruptions_and_offline_keep_the_last_working_tree() {
        let dir = TempDir::new().unwrap();
        let paths = paths(&dir);
        let inputs = Inputs {
            paths: paths.clone(),
            force: false,
            trust: std::env::var_os("TINYTEX_TEST_CERTS").map(PathBuf::from),
            path_env: Arc::new(OnceLock::from(std::env::var("PATH").unwrap())),
            log: Arc::new(Log::new(dir.path().join("log.txt"))),
        };
        let interrupt_at = |prefix: &'static str| {
            let progress = Arc::new(Progress::new(Status::Missing));
            let watcher = {
                let progress = Arc::clone(&progress);
                std::thread::spawn(move || loop {
                    let status = progress.status.lock().unwrap().clone();
                    if let Status::Preparing { step, .. } = status {
                        if step.starts_with(prefix) {
                            std::thread::sleep(Duration::from_millis(300));
                            progress.cancel.store(true, Ordering::SeqCst);
                            return;
                        }
                    }
                    if progress.cancel.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                })
            };
            let outcome = prepare(&inputs, &progress);
            progress.cancel.store(true, Ordering::SeqCst);
            watcher.join().unwrap();
            outcome
        };
        // 1. Interrupted download: nothing is published, no partial file stays.
        assert_eq!(interrupt_at("Downloading"), Err(CANCELLED.to_string()));
        assert!(!root(&paths).exists());
        let asset = pin().unwrap().asset;
        assert!(!downloads(&paths).join(format!("{asset}.partial")).exists());
        // 2. Interrupted package installation: the verified download is kept for the retry.
        assert_eq!(interrupt_at("Installing"), Err(CANCELLED.to_string()));
        assert!(!root(&paths).exists());
        assert!(downloads(&paths).join(asset).is_file());
        // 3. A complete preparation reuses the download and cleans up.
        prepare(&inputs, &Progress::new(Status::Missing)).unwrap();
        assert!(current(&paths) && !staging(&paths).exists());
        // 4. An upgrade interrupted during its packages keeps the working tree and its marker.
        let marker = root(&paths).join(".square-ready");
        let older = fs::read_to_string(&marker)
            .unwrap()
            .replace(RELEASE, "v2000.01.01");
        fs::write(&marker, &older).unwrap();
        assert_eq!(interrupt_at("Installing"), Err(CANCELLED.to_string()));
        assert_eq!(fs::read_to_string(&marker).unwrap(), older);
        assert!(bin_dir(&paths).unwrap().join("latexmk").exists());
        // 5. Offline: a ready tree needs no network; a preparation fails with the reason and
        // still leaves the working tree.
        std::env::set_var("HTTPS_PROXY", "http://127.0.0.1:9");
        std::env::set_var("https_proxy", "http://127.0.0.1:9");
        // The verified download of step 4 is reused, so it fails at the packages.
        let failed = prepare(&inputs, &Progress::new(Status::Missing));
        assert!(
            failed
                .as_ref()
                .is_err_and(|e| e.contains("could not be reached")),
            "{failed:?}"
        );
        // Without that download, it fails at the download.
        fs::remove_file(downloads(&paths).join(asset)).unwrap();
        let failed = prepare(&inputs, &Progress::new(Status::Missing));
        assert!(
            failed
                .as_ref()
                .is_err_and(|e| e.contains("Cannot download LaTeX")),
            "{failed:?}"
        );
        assert_eq!(fs::read_to_string(&marker).unwrap(), older);
        fs::write(&marker, older.replace("v2000.01.01", RELEASE)).unwrap();
        prepare(&inputs, &Progress::new(Status::Missing)).unwrap();
        std::env::remove_var("HTTPS_PROXY");
        std::env::remove_var("https_proxy");
    }

    #[test]
    fn links_must_stay_inside_the_top_folder() {
        let link = Path::new(".TinyTeX/bin/x86_64-linux/latexmk");
        assert!(inside(
            link,
            Path::new("../../texmf-dist/scripts/latexmk/latexmk.pl")
        ));
        assert!(!inside(link, Path::new("../../../outside")));
        assert!(!inside(link, Path::new("/usr/bin/perl")));
        assert!(inside(Path::new(".TinyTeX/a"), Path::new("b")));
        assert!(!inside(Path::new(".TinyTeX/a"), Path::new("..")));
    }
}
