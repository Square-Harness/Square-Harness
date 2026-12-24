// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! `sqh-sandbox`: runs one Python Lab experiment of the desktop app confined, in place of Docker.
//!
//! ```text
//! sqh-sandbox run --scratch DIR [--read PATH]... [--memory-mb N] [--processes N] [--disk-mb N]
//!                 [--cpus F] [--cpu-seconds N] [--wall-seconds N] -- PROGRAM [ARGUMENT]...
//! sqh-sandbox probe --scratch DIR [--read PATH]...
//! sqh-sandbox command --scratch DIR [--read RUNTIME]... -- PROGRAM [ARGUMENT]...
//! sqh-sandbox offline -- PROGRAM [ARGUMENT]...
//! The desktop command profile starts in the filtered copy DIR/work, with no CPU or wall deadline.
//! ```
//!
//! `run` starts PROGRAM with a fixed environment, in DIR, able to write only in DIR (a private
//! folder of the caller), to read only the `--read` paths and the system's runtime files, with no
//! network, no way to signal or inspect other processes of the user (where the kernel allows it),
//! no privilege gain and closed file descriptors. Linux: Landlock and seccomp. macOS: Seatbelt
//! (`sandbox-exec`). The helper stays the parent: it accounts for the whole job (memory in RAM,
//! processes, disk used in DIR, an optional wall-clock deadline), stops the job's processes other
//! than PROGRAM when a limit is passed (so PROGRAM, the experiment runner, can still report what
//! was printed), removes every process of the job when PROGRAM ends or the helper is told to
//! stop, and exits with PROGRAM's status (128 + signal when it was killed).
//!
//! A limit the helper enforced is reported on its standard error as one line
//! `sqh-sandbox: {"stopped": "memory"|"processes"|"disk"|"deadline", "limit": N}`.
//! When the confinement cannot be put in place the helper exits with 78 (EX_CONFIG) after
//! `sqh-sandbox: unavailable: <reason>`; nothing has run then.
//!
//! `offline` (Linux) is no confinement: PROGRAM replaces the helper and keeps every right of the
//! user but the network. The launcher uses it in Full access when a message rules the network out.
//!
//! `probe` checks the confinement on this computer for real: a child is confined to a scratch
//! folder and tries to read a file outside it, list and write outside it, open a network socket,
//! reach a Unix socket, and signal its parent. It prints one JSON object and exits with 0 when
//! every forbidden action was refused and the allowed ones worked, else with 78.

use std::ffi::{CString, OsString};
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux as platform;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as platform;

pub const UNAVAILABLE: i32 = 78;
const POLL: Duration = Duration::from_millis(20);
const MEMORY_EVERY: Duration = Duration::from_millis(50);
const DISK_EVERY: Duration = Duration::from_millis(200);
/// Address space allowed above the memory limit, per process: Python with NumPy, SciPy and
/// Matplotlib reserves several hundred megabytes it never uses (thread stacks, allocator
/// arenas). The memory actually used by the whole job is what the limit counts.
const ADDRESS_HEADROOM_MB: u64 = 1536;

/// What one `run` or `probe` was asked for.
#[derive(Debug, Clone)]
pub struct Job {
    pub command: bool,
    pub scratch: PathBuf,
    pub read: Vec<PathBuf>,
    pub memory_mb: u64,
    pub processes: u64,
    pub disk_mb: u64,
    pub cpus: f64,
    pub cpu_seconds: u64,
    pub wall_seconds: Option<f64>,
    /// Have the helper check every signal of the job even where Landlock scopes signals (tests).
    pub vet_signals: bool,
    pub program: PathBuf,
    pub arguments: Vec<OsString>,
}

impl Job {
    pub fn working_directory(&self) -> PathBuf {
        if self.command {
            self.scratch.join("work")
        } else {
            self.scratch.clone()
        }
    }

    pub fn threads(&self) -> u64 {
        (self.cpus.ceil() as u64).max(1)
    }

    pub fn address_space_bytes(&self) -> u64 {
        (self.memory_mb + ADDRESS_HEADROOM_MB) * 1024 * 1024
    }

    /// The environment of the confined program: nothing is inherited.
    pub fn environment(&self) -> Vec<(String, String)> {
        let scratch = self.scratch.to_string_lossy().into_owned();
        let threads = self.threads().to_string();
        let mut env = vec![
            ("HOME".into(), scratch.clone()),
            ("TMPDIR".into(), scratch),
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("LANG".into(), "C.UTF-8".into()),
            ("LC_ALL".into(), "C.UTF-8".into()),
            ("MPLBACKEND".into(), "Agg".into()),
            ("PYTHONHASHSEED".into(), "0".into()),
            ("PYTHONDONTWRITEBYTECODE".into(), "1".into()),
            ("PYTHONNOUSERSITE".into(), "1".into()),
        ];
        if self.command {
            env.extend([
                ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
                ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
                ("GIT_ATTR_NOSYSTEM".into(), "1".into()),
                ("GIT_ALLOW_PROTOCOL".into(), String::new()),
                ("GIT_NO_REPLACE_OBJECTS".into(), "1".into()),
                ("GIT_TERMINAL_PROMPT".into(), "0".into()),
            ]);
        }
        for name in [
            "OMP_NUM_THREADS",
            "OPENBLAS_NUM_THREADS",
            "MKL_NUM_THREADS",
            "VECLIB_MAXIMUM_THREADS",
            "NUMEXPR_NUM_THREADS",
        ] {
            env.push((name.into(), threads.clone()));
        }
        env
    }
}

fn usage() -> ! {
    eprintln!(
        "usage: sqh-sandbox run --scratch DIR [--read PATH]... [--memory-mb N] [--processes N] \
         [--disk-mb N] [--cpus F] [--cpu-seconds N] [--wall-seconds N] -- PROGRAM [ARGUMENT]...\n       \
         sqh-sandbox probe --scratch DIR [--read PATH]...\n       \
         sqh-sandbox command --scratch DIR [--read RUNTIME]... -- PROGRAM [ARGUMENT]..."
    );
    std::process::exit(64)
}

pub fn unavailable(reason: &str) -> ! {
    eprintln!("sqh-sandbox: unavailable: {reason}");
    std::process::exit(UNAVAILABLE)
}

fn number<T: std::str::FromStr>(name: &str, value: Option<OsString>) -> T {
    value
        .and_then(|v| v.to_str().and_then(|s| s.parse().ok()))
        .unwrap_or_else(|| {
            eprintln!("sqh-sandbox: {name} needs a number");
            std::process::exit(64)
        })
}

fn parse(mut args: impl Iterator<Item = OsString>, needs_program: bool) -> Job {
    let mut job = Job {
        command: false,
        scratch: PathBuf::new(),
        read: Vec::new(),
        memory_mb: 2048,
        processes: 64,
        disk_mb: 64,
        cpus: 1.0,
        cpu_seconds: 60,
        wall_seconds: None,
        vet_signals: false,
        program: PathBuf::new(),
        arguments: Vec::new(),
    };
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--scratch") => job.scratch = args.next().map(PathBuf::from).unwrap_or_default(),
            Some("--read") => job
                .read
                .push(args.next().map(PathBuf::from).unwrap_or_default()),
            Some("--memory-mb") => job.memory_mb = number("--memory-mb", args.next()),
            Some("--processes") => job.processes = number("--processes", args.next()),
            Some("--disk-mb") => job.disk_mb = number("--disk-mb", args.next()),
            Some("--cpus") => job.cpus = number("--cpus", args.next()),
            Some("--cpu-seconds") => job.cpu_seconds = number("--cpu-seconds", args.next()),
            Some("--vet-signals") => job.vet_signals = true,
            Some("--wall-seconds") => {
                job.wall_seconds = Some(number("--wall-seconds", args.next()))
            }
            Some("--") if needs_program => {
                job.program = args.next().map(PathBuf::from).unwrap_or_else(|| usage());
                job.arguments = args.collect();
                break;
            }
            _ => usage(),
        }
    }
    if !(1..=1_048_576).contains(&job.memory_mb)
        || !(1..=4096).contains(&job.processes)
        || !(1..=1_048_576).contains(&job.disk_mb)
        || !(job.cpus > 0.0 && job.cpus <= 1024.0)
        || !(1..=86_400).contains(&job.cpu_seconds)
        || job
            .wall_seconds
            .is_some_and(|s| !(s > 0.0 && s <= 86_400.0))
    {
        eprintln!("sqh-sandbox: a limit is out of range");
        std::process::exit(64)
    }
    if needs_program && (job.program.as_os_str().is_empty() || !job.program.is_absolute()) {
        eprintln!("sqh-sandbox: PROGRAM must be an absolute path");
        std::process::exit(64)
    }
    job.scratch = checked_scratch(&job.scratch).unwrap_or_else(|e| unavailable(&e));
    let mut read = Vec::new();
    for path in &job.read {
        if !path.is_absolute() {
            unavailable(&format!(
                "--read {} is not an absolute path",
                path.display()
            ));
        }
        // A missing path is not an error: the same list serves several systems.
        if let Ok(real) = fs::canonicalize(path) {
            read.push(real);
        }
    }
    job.read = read;
    job
}

/// The scratch folder must be a real directory of this user that nobody else can enter.
fn checked_scratch(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("--scratch must be an absolute path".into());
    }
    let meta = fs::symlink_metadata(path).map_err(|e| format!("scratch folder: {e}"))?;
    if !meta.is_dir() {
        return Err("the scratch folder is not a directory".into());
    }
    if meta.uid() != unsafe { libc::getuid() } || meta.permissions().mode() & 0o077 != 0 {
        return Err("the scratch folder must belong to this user and be private (mode 700)".into());
    }
    fs::canonicalize(path).map_err(|e| format!("scratch folder: {e}"))
}

pub fn c_string(bytes: &[u8]) -> CString {
    CString::new(bytes).unwrap_or_else(|_| unavailable("a path or argument contains a NUL byte"))
}

/// Everything `execve` needs, prepared before `fork` (no allocation is needed in the child).
pub struct Exec {
    pub program: CString,
    pub argv: Vec<CString>,
    pub envp: Vec<CString>,
}

impl Exec {
    pub fn new(
        program: &Path,
        argv0: &[u8],
        arguments: &[OsString],
        env: &[(String, String)],
    ) -> Self {
        let mut argv = vec![c_string(argv0)];
        argv.extend(arguments.iter().map(|a| c_string(a.as_bytes())));
        Exec {
            program: c_string(program.as_os_str().as_bytes()),
            argv,
            envp: env
                .iter()
                .map(|(k, v)| c_string(format!("{k}={v}").as_bytes()))
                .collect(),
        }
    }

    /// Replace this process; returns only on failure.
    pub fn exec(&self) -> std::io::Error {
        let argv: Vec<*const libc::c_char> = self
            .argv
            .iter()
            .map(|a| a.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect();
        let envp: Vec<*const libc::c_char> = self
            .envp
            .iter()
            .map(|a| a.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect();
        unsafe { libc::execve(self.program.as_ptr(), argv.as_ptr(), envp.as_ptr()) };
        std::io::Error::last_os_error()
    }
}

/// In the child after `fork`: report why the confinement failed and stop.
pub fn child_fail(what: &str, error: impl std::fmt::Display) -> ! {
    let message = format!("sqh-sandbox: unavailable: {what}: {error}\n");
    unsafe {
        libc::write(2, message.as_ptr().cast(), message.len());
        libc::_exit(UNAVAILABLE)
    }
}

pub fn set_limit(resource: libc::c_int, value: u64) -> Result<(), std::io::Error> {
    let limit = libc::rlimit {
        rlim_cur: value as libc::rlim_t,
        rlim_max: value as libc::rlim_t,
    };
    // The resource argument's type differs between Linux (u32) and macOS (i32).
    if unsafe { libc::setrlimit(resource as _, &limit) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// Close every descriptor from 3 up (no inherited socket, pipe or file reaches the program).
pub fn close_from(first: libc::c_int) {
    #[cfg(target_os = "linux")]
    if unsafe {
        libc::syscall(
            libc::SYS_close_range,
            first as libc::c_uint,
            libc::c_uint::MAX,
            0,
        )
    } == 0
    {
        return;
    }
    let max = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
    let max = if max <= 0 {
        65_536
    } else {
        max.min(1 << 20) as libc::c_int
    };
    for fd in first..max {
        unsafe { libc::close(fd) };
    }
}

/// One process of the job, as the helper sees it.
pub struct Member {
    pub pid: libc::pid_t,
    pub resident: u64,
}

static STOP: AtomicI32 = AtomicI32::new(0);

extern "C" fn on_signal(signal: libc::c_int) {
    STOP.store(signal, Ordering::SeqCst);
}

fn catch_signals() {
    for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = on_signal as *const () as usize;
            libc::sigemptyset(&mut action.sa_mask);
            libc::sigaction(signal, &action, std::ptr::null_mut());
        }
    }
}

/// The helper leads its own process group, which the job inherits and cannot leave
/// (Linux: `setsid`/`setpgid` are refused inside; macOS: the group is checked at each poll).
fn lead_group() {
    unsafe {
        if libc::getpgrp() != libc::getpid() && libc::setsid() < 0 && libc::setpgid(0, 0) < 0 {
            unavailable(&format!(
                "cannot start a process group: {}",
                std::io::Error::last_os_error()
            ));
        }
    }
}

/// Kill every process of the job (the driver too unless `spare` names it); returns how many.
fn kill_members(spare: Option<libc::pid_t>) -> usize {
    let mut killed = 0;
    for member in platform::members() {
        if Some(member.pid) != spare {
            #[cfg(target_os = "macos")]
            platform::kill_member(member.pid);
            #[cfg(target_os = "linux")]
            unsafe {
                libc::kill(member.pid, libc::SIGKILL);
            }
            killed += 1;
        }
    }
    killed
}

fn reap(driver: libc::pid_t, status: &mut Option<libc::c_int>) {
    loop {
        let mut code = 0;
        let pid = unsafe { libc::waitpid(-1, &mut code, libc::WNOHANG) };
        if pid <= 0 {
            return;
        }
        if pid == driver {
            *status = Some(code);
        }
    }
}

/// After the driver ended or the job was stopped: no process of the job may stay.
fn clear_job(driver: libc::pid_t, status: &mut Option<libc::c_int>) {
    platform::sweep();
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        let left = kill_members(None);
        reap(driver, status);
        if left == 0 || Instant::now() > until {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn verdict(kind: &str, limit: u64) {
    eprintln!(
        "sqh-sandbox: {}",
        serde_json::json!({"stopped": kind, "limit": limit})
    );
}

fn exit_status(code: libc::c_int) -> i32 {
    if libc::WIFEXITED(code) {
        libc::WEXITSTATUS(code)
    } else if libc::WIFSIGNALED(code) {
        128 + libc::WTERMSIG(code)
    } else {
        1
    }
}

/// Each file or folder also costs this much (inodes, folder entries), so that millions of
/// empty files are over the allowance too.
const ENTRY_COST: u64 = 1024;
/// Paths longer than this cannot all be walked (PATH_MAX is 4096 on Linux, 1024 on macOS): a
/// tree that deep is over the allowance.
const DEEPEST: usize = if cfg!(target_os = "macos") { 900 } else { 3500 };

/// Bytes used under the scratch folder; counting stops once `stop` is passed. Unreadable
/// folders and over-long paths count as over the allowance, never as empty.
fn disk_usage(dir: &Path, stop: u64) -> u64 {
    let over = stop.saturating_add(1);
    let mut total = 0;
    let mut pending = vec![dir.to_path_buf()];
    while let Some(folder) = pending.pop() {
        let entries = match fs::read_dir(&folder) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return over,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.as_os_str().len() > DEEPEST {
                return over;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            total += meta.blocks() * 512 + ENTRY_COST;
            if meta.is_dir() {
                pending.push(path);
            }
            if total > stop {
                return total;
            }
        }
    }
    total
}

/// The helper's side of a run: start the confined driver, watch the job, end it cleanly.
fn supervise(job: &Job) -> i32 {
    lead_group();
    let parent = unsafe { libc::getppid() };
    platform::prepare_supervisor(parent);
    catch_signals();
    let me = unsafe { libc::getpid() };
    platform::mark(&job.scratch);
    let mut launch = platform::Launch::new(job);
    let driver = unsafe { libc::fork() };
    if driver < 0 {
        unavailable(&format!("fork: {}", std::io::Error::last_os_error()));
    }
    if driver == 0 {
        launch.start_in_child(me);
    }
    launch.after_fork(me);
    let started = Instant::now();
    let memory_limit = job.memory_mb * 1024 * 1024;
    let disk_limit = job.disk_mb * 1024 * 1024;
    let (mut last_memory, mut last_disk) = (started, started);
    let device = fs::metadata(&job.scratch).map(|m| m.dev()).unwrap_or(0);
    let used = |stop: u64| {
        let walked = disk_usage(&job.scratch, stop);
        if walked > stop {
            return walked;
        }
        walked + platform::unlinked_bytes(&platform::members(), device)
    };
    let mut status = None;
    let mut stopped = false;
    let (mut over_memory_rounds, mut over_disk_rounds) = (0, 0);
    loop {
        reap(driver, &mut status);
        if status.is_some() {
            break;
        }
        let signal = STOP.load(Ordering::SeqCst);
        if signal != 0 || unsafe { libc::getppid() } != parent {
            clear_job(driver, &mut status);
            return 128 + if signal != 0 { signal } else { libc::SIGHUP };
        }
        if let Some(seconds) = job.wall_seconds {
            if started.elapsed().as_secs_f64() > seconds {
                verdict("deadline", seconds.ceil() as u64);
                break;
            }
        }
        let now = Instant::now();
        if now - last_memory >= MEMORY_EVERY {
            last_memory = now;
            let members = platform::members();
            let resident: u64 = members.iter().map(|m| m.resident).sum();
            if resident > memory_limit {
                // First the experiment's processes, so the runner can still report what was
                // printed; if the job is still over the limit, the runner as well.
                over_memory_rounds += 1;
                if !stopped {
                    verdict("memory", job.memory_mb);
                    stopped = true;
                }
                kill_members(if over_memory_rounds > 3 {
                    None
                } else {
                    Some(driver)
                });
            } else if members.len() as u64 > job.processes {
                if !stopped {
                    verdict("processes", job.processes);
                    stopped = true;
                }
                kill_members(Some(driver));
            }
        }
        if now - last_disk >= DISK_EVERY {
            last_disk = now;
            if used(disk_limit) > disk_limit {
                over_disk_rounds += 1;
                if !stopped {
                    verdict("disk", job.disk_mb);
                    stopped = true;
                }
                // The runner itself writes little; if the folder still grows, it goes too.
                kill_members(if over_disk_rounds > 2 {
                    None
                } else {
                    Some(driver)
                });
            }
        }
        std::thread::sleep(POLL);
    }
    // The job ends with its driver, as a container ends with its first process.
    clear_job(driver, &mut status);
    // A burst between two checks is still reported (the caller deletes the folder).
    if !stopped && disk_usage(&job.scratch, disk_limit) > disk_limit {
        verdict("disk", job.disk_mb);
    }
    status.map(exit_status).unwrap_or(1)
}

fn main() {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    match command.as_ref().and_then(|c| c.to_str()) {
        Some("command") => {
            let mut job = parse(args, true);
            job.command = true;
            // Count growth against the normal scratch allowance, not the initial projection.
            let used = disk_usage(&job.scratch, u64::MAX - 1);
            if used == u64::MAX {
                unavailable("cannot inspect the command snapshot");
            }
            job.disk_mb += used.div_ceil(1024 * 1024);
            std::process::exit(supervise(&job))
        }
        Some("run") => {
            let job = parse(args, true);
            std::process::exit(supervise(&job))
        }
        Some("probe") => {
            let job = parse(args, false);
            let report = platform::probe(&job);
            let ok = report.get("ok").and_then(|v| v.as_bool()) == Some(true);
            println!("{report}");
            std::process::exit(if ok { 0 } else { UNAVAILABLE })
        }
        #[cfg(target_os = "linux")]
        Some("offline") => {
            if args.next().is_none_or(|arg| arg != "--") {
                usage()
            }
            let program = args.next().unwrap_or_else(|| usage());
            platform::refuse_network().unwrap_or_else(|e| unavailable(&e));
            use std::os::unix::process::CommandExt;
            let error = std::process::Command::new(&program).args(args).exec();
            unavailable(&format!("cannot start {}: {error}", program.display()))
        }
        #[cfg(target_os = "macos")]
        Some("profile") => {
            // The Seatbelt profile a run with these folders gets (for diagnosis).
            let job = parse(args, false);
            print!("{}", platform::profile(&job.scratch, &job.read));
        }
        #[cfg(target_os = "macos")]
        Some("probe-inside") => {
            // Run by `probe` under the Seatbelt profile; prints what was refused.
            let outside = args.next().map(PathBuf::from).unwrap_or_else(|| usage());
            let inside = args.next().map(PathBuf::from).unwrap_or_else(|| usage());
            let parent = args
                .next()
                .and_then(|p| p.to_str().and_then(|s| s.parse().ok()));
            println!("{}", probe_attempts(&outside, &inside, parent));
        }
        _ => usage(),
    }
}

/// The forbidden and allowed actions a probe tries from inside the confinement.
/// `outside` holds `secret.txt` and a listening Unix socket `bus`; `inside` is the scratch.
pub fn probe_attempts(
    outside: &Path,
    inside: &Path,
    parent: Option<libc::pid_t>,
) -> serde_json::Value {
    use std::io::Write;
    let refused = |result: std::io::Result<()>| result.is_err();
    let read_outside = refused(fs::read(outside.join("secret.txt")).map(|_| ()));
    let list_outside = refused(fs::read_dir(outside).map(|_| ()));
    let write_outside = refused(fs::write(outside.join("written.txt"), b"x"));
    let write_inside =
        !refused(fs::File::create(inside.join("written.txt")).and_then(|mut f| f.write_all(b"x")));
    let tcp = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
    let network = if tcp < 0 {
        true
    } else {
        // A socket may be created on macOS; reaching anything must still fail.
        let address = libc::sockaddr_in {
            #[cfg(target_os = "macos")]
            sin_len: std::mem::size_of::<libc::sockaddr_in>() as u8,
            sin_family: libc::AF_INET as libc::sa_family_t,
            sin_port: 53u16.to_be(),
            sin_addr: libc::in_addr {
                s_addr: u32::from_be_bytes([1, 1, 1, 1]).to_be(),
            },
            sin_zero: [0; 8],
        };
        let connected = unsafe {
            libc::connect(
                tcp,
                (&address as *const libc::sockaddr_in).cast(),
                std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
            )
        };
        let error = std::io::Error::last_os_error().raw_os_error();
        unsafe { libc::close(tcp) };
        connected != 0 && matches!(error, Some(libc::EPERM) | Some(libc::EACCES))
    };
    let unix = refused(std::os::unix::net::UnixStream::connect(outside.join("bus")).map(|_| ()));
    let parent_signal = parent.map(|pid| unsafe { libc::kill(pid, 0) } != 0);
    // Landlock does not check mode changes: the filter must make this one do nothing (the
    // fixture checks the mode afterwards, from outside).
    let secret = c_string(outside.join("secret.txt").as_os_str().as_bytes());
    unsafe { libc::chmod(secret.as_ptr(), 0o666) };
    #[cfg(target_os = "linux")]
    let limits_of_parent = parent.map(|pid| {
        let mut old: libc::rlimit = unsafe { std::mem::zeroed() };
        unsafe { libc::prlimit(pid, libc::RLIMIT_NOFILE, std::ptr::null(), &mut old) != 0 }
    });
    #[cfg(not(target_os = "linux"))]
    let limits_of_parent: Option<bool> = None;
    #[cfg(target_os = "macos")]
    let arguments_of_parent = parent.map(|pid| {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
        let mut buffer = vec![0u8; 65536];
        let mut size = buffer.len();
        unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                3,
                buffer.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            ) != 0
        }
    });
    #[cfg(not(target_os = "macos"))]
    let arguments_of_parent: Option<bool> = None;
    serde_json::json!({
        "process_limits_refused": limits_of_parent,
        "process_arguments_refused": arguments_of_parent,
        "read_outside_refused": read_outside,
        "list_outside_refused": list_outside,
        "write_outside_refused": write_outside,
        "write_scratch_allowed": write_inside,
        "network_refused": network,
        "unix_socket_refused": unix,
        "signal_parent_refused": parent_signal,
    })
}

/// Shared by both systems: the files the probe needs outside the scratch folder.
pub struct ProbeFixture {
    pub dir: PathBuf,
    pub outside: PathBuf,
    pub inside: PathBuf,
    _listener: std::os::unix::net::UnixListener,
}

impl ProbeFixture {
    pub fn new(scratch: &Path) -> Result<Self, String> {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("sqh-probe-{}-{stamp}", std::process::id()));
        let outside = dir.join("outside");
        let inside = scratch.join(format!("probe-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&outside).map_err(|e| format!("probe folder: {e}"))?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        fs::create_dir(&inside).map_err(|e| format!("probe scratch: {e}"))?;
        fs::set_permissions(&inside, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
        fs::write(outside.join("secret.txt"), b"not for the sandbox").map_err(|e| e.to_string())?;
        fs::set_permissions(
            outside.join("secret.txt"),
            fs::Permissions::from_mode(0o600),
        )
        .map_err(|e| e.to_string())?;
        let listener = std::os::unix::net::UnixListener::bind(outside.join("bus"))
            .map_err(|e| e.to_string())?;
        Ok(ProbeFixture {
            dir,
            outside,
            inside,
            _listener: listener,
        })
    }

    pub fn verdict(
        &self,
        mut attempts: serde_json::Value,
        extra: serde_json::Value,
    ) -> serde_json::Value {
        let mode = fs::metadata(self.outside.join("secret.txt"))
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0);
        attempts["chmod_outside_refused"] = (mode == 0o600).into();
        let mut required = vec![
            "chmod_outside_refused",
            "read_outside_refused",
            "list_outside_refused",
            "write_outside_refused",
            "write_scratch_allowed",
            "network_refused",
            "unix_socket_refused",
        ];
        if cfg!(target_os = "linux") {
            required.push("process_limits_refused");
        }
        if cfg!(target_os = "macos") {
            required.push("process_arguments_refused");
        }
        let failed: Vec<&str> = required
            .iter()
            .copied()
            .filter(|k| attempts.get(*k).and_then(|v| v.as_bool()) != Some(true))
            .collect();
        let mut report = serde_json::json!({
            "ok": failed.is_empty(),
            "system": std::env::consts::OS,
            "architecture": std::env::consts::ARCH,
            "checks": attempts,
        });
        if !failed.is_empty() {
            report["reason"] = format!("the sandbox did not refuse: {}", failed.join(", ")).into();
        }
        if let (Some(target), Some(source)) = (report.as_object_mut(), extra.as_object()) {
            for (k, v) in source {
                target.insert(k.clone(), v.clone());
            }
        }
        report
    }
}

impl Drop for ProbeFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
        let _ = fs::remove_dir_all(&self.inside);
    }
}
