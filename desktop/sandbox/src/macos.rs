// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! macOS confinement: a deny-by-default Seatbelt profile applied by `/usr/bin/sandbox-exec`
//! (files: the system runtime and the `--read` paths for reading, the scratch folder for reading
//! and writing; no network; signals only within the sandbox), resource limits, and the helper's
//! accounting of the job's memory (`phys_footprint`, since macOS does not enforce RLIMIT_AS) and
//! processes. A process that leaves the helper's process group (`setsid`, which Seatbelt does
//! not refuse) is found among the user's processes as one confined by this run's profile:
//! two protected marker files distinguish even jobs with the same scratch folder. Signals are
//! addressed to a checked audit token so PID reuse cannot redirect them to another process.

use crate::{child_fail, close_from, set_limit, unavailable, Exec, Job, Member, ProbeFixture};
use std::collections::BTreeSet;
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};

extern "C" {
    /// libsystem_sandbox: 0 when `pid` may perform `operation` on the filter's argument.
    fn sandbox_check(
        pid: libc::pid_t,
        operation: *const libc::c_char,
        kind: libc::c_int,
        ...
    ) -> libc::c_int;
    static mach_task_self_: libc::mach_port_t;
    fn task_name_for_pid(
        target: libc::mach_port_t,
        pid: libc::pid_t,
        task: *mut libc::mach_port_t,
    ) -> libc::kern_return_t;
    fn mach_port_deallocate(
        task: libc::mach_port_t,
        name: libc::mach_port_t,
    ) -> libc::kern_return_t;
    fn proc_signal_with_audittoken(token: *const AuditToken, signal: libc::c_int) -> libc::c_int;
}
type AuditToken = [libc::integer_t; 8];
const TASK_AUDIT_TOKEN: libc::task_flavor_t = 15;
const SANDBOX_FILTER_NONE: libc::c_int = 0;
const SANDBOX_FILTER_PATH: libc::c_int = 1;
const SANDBOX_CHECK_NO_REPORT: libc::c_int = 0x4000_0000;

/// A general sandbox with access to the temporary directory can also write our scratch
/// folder. Only this profile distinguishes two randomly named files in that folder.
struct Markers {
    readable: CString,
    hidden: CString,
}
static MARKERS: OnceLock<Markers> = OnceLock::new();
/// Processes of the job found outside its process group; followed from then on.
static ESCAPED: Mutex<BTreeSet<libc::pid_t>> = Mutex::new(BTreeSet::new());
static CALLS: AtomicU32 = AtomicU32::new(0);
/// The full scan of the user's processes runs on every this many calls (each costs a few
/// system calls per process), and on every call after `sweep`.
const SCAN_EVERY: u32 = 8;

/// Look at every process of the user on the next calls (the job is being cleared).
pub fn sweep() {
    CALLS.store(u32::MAX - 1_000_000, Ordering::SeqCst);
}

fn confined_by_this_run(pid: libc::pid_t) -> bool {
    let Some(markers) = MARKERS.get() else {
        return false;
    };
    let check = |operation: &std::ffi::CStr, path: &CString| unsafe {
        sandbox_check(
            pid,
            operation.as_ptr(),
            SANDBOX_FILTER_PATH | SANDBOX_CHECK_NO_REPORT,
            path.as_ptr(),
        )
    };
    // A missing path can look like a denial even to an unrestricted process. Require a
    // positive result at each path and the exact asymmetric access of this profile.
    (unsafe { sandbox_check(pid, std::ptr::null(), SANDBOX_FILTER_NONE) == 1 })
        && check(c"file-read-data", &markers.readable) == 0
        && check(c"file-read-data", &markers.hidden) == 1
        && check(c"file-read-metadata", &markers.hidden) == 0
        && check(c"file-write-data", &markers.readable) == 1
}

/// Get the identity first and then check the current profile. The kernel checks the
/// token's PID version at signal delivery. Never fall back to a bare PID on failure.
fn job_token(pid: libc::pid_t) -> Option<AuditToken> {
    let mut task = 0;
    let mut token = [0; 8];
    let mut count = token.len() as libc::mach_msg_type_number_t;
    unsafe {
        let me = mach_task_self_;
        if task_name_for_pid(me, pid, &mut task) != 0 {
            return None;
        }
        let status = libc::task_info(task, TASK_AUDIT_TOKEN, token.as_mut_ptr(), &mut count);
        mach_port_deallocate(me, task);
        if status != 0 || count as usize != token.len() {
            return None;
        }
    }
    confined_by_this_run(pid).then_some(token)
}

pub fn kill_member(pid: libc::pid_t) {
    if let Some(token) = job_token(pid) {
        unsafe { proc_signal_with_audittoken(&token, libc::SIGKILL) };
    }
}

const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";
const PROC_PGRP_ONLY: u32 = 2;
const PROC_UID_ONLY: u32 = 4;
const PROC_PPID_ONLY: u32 = 6;
/// Read-only system paths the Python runtime and its numerical libraries need.
const SYSTEM_READ: &[&str] = &[
    "/System",
    "/usr/lib",
    "/usr/libexec",
    "/usr/share",
    "/usr/bin",
    "/bin",
    "/Library/Apple",
    "/Library/Fonts",
    "/private/var/db/timezone",
    "/private/var/db/dyld",
    // The dyld shared cache on macOS 13 and later lives in the OS cryptex.
    "/System/Volumes/Preboot/Cryptexes",
    "/private/preboot/Cryptexes",
    "/private/etc/localtime",
    "/dev/null",
    "/dev/zero",
    "/dev/random",
    "/dev/urandom",
];
const SYSTEM_EXEC: &[&str] = &["/usr/bin", "/bin"];
/// The only kernel settings a run may read: hardware and OS facts the numerical libraries ask
/// for. Never the process table (`kern.proc`, `kern.procargs2`: other programs' arguments and
/// environment).
const SYSCTLS: &str = "(sysctl-name-prefix \"hw.\") (sysctl-name-prefix \"machdep.\") \
     (sysctl-name-prefix \"kern.os\") (sysctl-name \"kern.version\") (sysctl-name \"kern.hostname\") \
     (sysctl-name \"kern.argmax\") (sysctl-name \"kern.maxfilesperproc\") (sysctl-name \"kern.maxproc\") \
     (sysctl-name \"kern.ngroups\") (sysctl-name \"kern.usrstack64\") (sysctl-name \"kern.boottime\") \
     (sysctl-name \"kern.secure_kernel\") (sysctl-name \"kern.hv_vmm_present\") \
     (sysctl-name \"kern.clockrate\") (sysctl-name \"kern.memorystatus_level\") \
     (sysctl-name \"vm.loadavg\") (sysctl-name \"vm.footprint_suppressed\") \
     (sysctl-name \"sysctl.proc_translated\") (sysctl-name \"security.mac.lockdown_mode_state\") (sysctl-name \"sysctl.proc_native\")";

pub fn prepare_supervisor(_parent: libc::pid_t) {
    // macOS has no parent-death signal: the watch loop checks the parent at each poll.
}

/// The paths must exist for sandbox_check. They start empty, are protected against
/// changes by the profile, and disappear with the caller's private scratch directory.
pub fn mark(scratch: &Path) {
    let create = || {
        let mut nonce = 0u128;
        unsafe { libc::arc4random_buf((&mut nonce as *mut u128).cast(), 16) };
        let path = scratch.join(format!(".sqh-{nonce:032x}"));
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .unwrap_or_else(|e| unavailable(&format!("cannot create sandbox marker: {e}")));
        crate::c_string(path.as_os_str().as_encoded_bytes())
    };
    MARKERS.get_or_init(|| Markers {
        readable: create(),
        hidden: create(),
    });
}

fn pids(kind: u32, info: u32) -> Vec<libc::pid_t> {
    let mut buffer = vec![0 as libc::pid_t; 4096];
    let bytes = unsafe {
        libc::proc_listpids(
            kind,
            info,
            buffer.as_mut_ptr().cast(),
            (buffer.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int,
        )
    };
    if bytes <= 0 {
        return Vec::new();
    }
    buffer.truncate(bytes as usize / std::mem::size_of::<libc::pid_t>());
    buffer.retain(|p| *p > 0);
    buffer
}

fn footprint(pid: libc::pid_t) -> u64 {
    let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
    let done = unsafe {
        libc::proc_pid_rusage(
            pid,
            libc::RUSAGE_INFO_V2,
            (&mut info as *mut libc::rusage_info_v2).cast(),
        )
    };
    if done == 0 {
        info.ri_phys_footprint
    } else {
        0
    }
}

/// The processes of the job: the helper's process group, every descendant of the helper, the
/// processes found confined by this run's profile and their descendants.
pub fn members() -> Vec<Member> {
    let me = unsafe { libc::getpid() };
    let mut found: BTreeSet<libc::pid_t> = pids(PROC_PGRP_ONLY, me as u32).into_iter().collect();
    let mut escaped = ESCAPED.lock().unwrap();
    escaped.retain(|pid| confined_by_this_run(*pid));
    if CALLS
        .fetch_add(1, Ordering::SeqCst)
        .is_multiple_of(SCAN_EVERY)
        || CALLS.load(Ordering::SeqCst) > u32::MAX - 2_000_000
    {
        for pid in pids(PROC_UID_ONLY, unsafe { libc::getuid() }) {
            if pid != me && !found.contains(&pid) && confined_by_this_run(pid) {
                escaped.insert(pid);
            }
        }
    }
    found.extend(escaped.iter().copied());
    let mut seen = BTreeSet::new();
    let mut pending: Vec<libc::pid_t> =
        std::iter::once(me).chain(escaped.iter().copied()).collect();
    drop(escaped);
    while let Some(parent) = pending.pop() {
        if !seen.insert(parent) || seen.len() > 100_000 {
            continue;
        }
        for child in pids(PROC_PPID_ONLY, parent as u32) {
            found.insert(child);
            pending.push(child);
        }
    }
    found.remove(&me);
    found
        .into_iter()
        .map(|pid| Member {
            pid,
            resident: footprint(pid),
        })
        .collect()
}

/// Not measured on macOS (the folder walk and the per-file limit apply).
pub fn unlinked_bytes(_members: &[Member], _device: u64) -> u64 {
    0
}

fn quoted(path: &Path) -> String {
    let text = path.to_string_lossy();
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        if c == '"' || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

fn filters(paths: &[PathBuf]) -> String {
    paths
        .iter()
        .map(|p| {
            // A folder, or a path that cannot be checked from here: everything beneath it.
            if p.is_file() {
                format!(" (literal {})", quoted(p))
            } else {
                format!(" (subpath {})", quoted(p))
            }
        })
        .collect()
}

/// The Seatbelt profile of a run. Everything not allowed here is refused. dyld reads the root
/// folder itself (its listing, not what is beneath): without it every program aborts. Reading
/// other processes' information (KERN_PROCARGS2 gives their arguments and environment) is
/// allowed even under `deny default` unless denied by name, hence the explicit deny.
pub fn profile(scratch: &Path, read: &[PathBuf]) -> String {
    // Not filtered by existence: some system paths cannot be checked from here (the cryptex).
    let mut readable: Vec<PathBuf> = SYSTEM_READ.iter().map(PathBuf::from).collect();
    readable.extend(read.iter().cloned());
    let mut executable: Vec<PathBuf> = SYSTEM_EXEC.iter().map(PathBuf::from).collect();
    executable.extend(read.iter().cloned());
    let mut protection = String::new();
    if let Some(markers) = MARKERS.get() {
        let literal = |p: &CString| quoted(Path::new(std::ffi::OsStr::from_bytes(p.as_bytes())));
        let readable = literal(&markers.readable);
        let hidden = literal(&markers.hidden);
        protection = format!(
            "(deny file-write* (literal {readable}) (literal {hidden}))\n\
             (deny file-read-data (literal {hidden}))\n"
        );
    }
    let scratch = quoted(scratch);
    format!(
        "(version 1)\n\
         (deny default)\n\
         (allow process-fork)\n\
         (allow process-exec{exec})\n\
         (allow signal (target same-sandbox))\n\
         (deny process-info*)\n\
         (allow process-info* (target same-sandbox))\n\
         (allow sysctl-read {SYSCTLS})\n\
         (allow ipc-posix-sem (ipc-posix-name-prefix \"/mp-\"))\n\
         (allow file-read-metadata)\n\
         (allow file-read-data (literal \"/\"))\n\
         (allow file-read*{read})\n\
         (allow file-map-executable{read})\n\
         (allow file-read* file-write* (subpath {scratch}))\n\
         (allow file-write-data (literal \"/dev/null\") (literal \"/dev/zero\"))\n\
         (allow file-ioctl (literal \"/dev/null\"))\n{protection}",
        exec = filters(&executable),
        read = filters(&readable),
    )
}

fn user_processes() -> u64 {
    pids(PROC_UID_ONLY, unsafe { libc::getuid() }).len() as u64
}

/// Prepared in the helper before `fork`.
pub struct Launch {
    job: Job,
    exec: Exec,
    nproc: u64,
}

impl Launch {
    pub fn new(job: &Job) -> Self {
        if !Path::new(SANDBOX_EXEC).exists() {
            unavailable("this macOS has no /usr/bin/sandbox-exec");
        }
        let mut arguments = vec![
            "-p".into(),
            profile(&job.scratch, &job.read).into(),
            job.program.clone().into_os_string(),
        ];
        arguments.extend(job.arguments.iter().cloned());
        let exec = Exec::new(
            Path::new(SANDBOX_EXEC),
            b"sandbox-exec",
            &arguments,
            &job.environment(),
        );
        Launch {
            job: job.clone(),
            exec,
            nproc: user_processes() + job.processes + 64,
        }
    }

    /// Nothing to set up in the helper on macOS (signals stay within the sandbox).
    pub fn after_fork(&mut self, _helper: libc::pid_t) {}

    pub fn start_in_child(&self, helper: libc::pid_t) -> ! {
        if unsafe { libc::getppid() } != helper {
            unsafe { libc::_exit(crate::UNAVAILABLE) };
        }
        let limits = [
            (libc::RLIMIT_CPU, self.job.cpu_seconds),
            (libc::RLIMIT_FSIZE, self.job.disk_mb * 1024 * 1024),
            (libc::RLIMIT_NOFILE, 256),
            (libc::RLIMIT_CORE, 0),
            (libc::RLIMIT_NPROC, self.nproc),
        ];
        for (resource, value) in limits {
            if self.job.command && resource == libc::RLIMIT_CPU {
                continue;
            }
            if let Err(e) = set_limit(resource, value) {
                child_fail(&format!("resource limit {resource}"), e);
            }
        }
        if let Err(e) = std::env::set_current_dir(self.job.working_directory()) {
            child_fail("scratch folder", e);
        }
        close_from(3);
        let error = self.exec.exec();
        child_fail("cannot start sandbox-exec", error)
    }
}

pub fn probe(job: &Job) -> serde_json::Value {
    if !Path::new(SANDBOX_EXEC).exists() {
        return serde_json::json!({"ok": false, "system": "macos", "reason": "this macOS has no /usr/bin/sandbox-exec"});
    }
    let fixture = ProbeFixture::new(&job.scratch).unwrap_or_else(|e| unavailable(&e));
    let helper =
        std::env::current_exe().unwrap_or_else(|e| unavailable(&format!("helper path: {e}")));
    let helper = std::fs::canonicalize(&helper).unwrap_or(helper);
    let mut read = job.read.clone();
    if let Some(dir) = helper.parent() {
        read.push(dir.to_path_buf());
    }
    let inside = std::fs::canonicalize(&fixture.inside).unwrap_or(fixture.inside.clone());
    let outside = std::fs::canonicalize(&fixture.outside).unwrap_or(fixture.outside.clone());
    let output = std::process::Command::new(SANDBOX_EXEC)
        .arg("-p")
        .arg(profile(&inside, &read))
        .arg(&helper)
        .arg("probe-inside")
        .arg(&outside)
        .arg(&inside)
        .arg(std::process::id().to_string())
        .env_clear()
        .env("HOME", &inside)
        .env("TMPDIR", &inside)
        .current_dir(&inside)
        .output();
    let output = match output {
        Ok(output) => output,
        Err(e) => {
            return serde_json::json!({"ok": false, "system": "macos", "reason": format!("sandbox-exec: {e}")})
        }
    };
    let attempts: serde_json::Value = match serde_json::from_slice(&output.stdout) {
        Ok(value) => value,
        Err(_) => {
            return serde_json::json!({
                "ok": false,
                "system": "macos",
                "reason": format!("the confined probe did not answer: {}",
                                  String::from_utf8_lossy(&output.stderr).trim()),
            })
        }
    };
    let version = std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    fixture.verdict(
        attempts,
        serde_json::json!({"macos": version, "signals_scoped": true}),
    )
}
