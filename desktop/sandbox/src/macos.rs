// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! macOS confinement: a deny-by-default Seatbelt profile applied by `/usr/bin/sandbox-exec`
//! (files: the system runtime and the `--read` paths for reading, the scratch folder for reading
//! and writing; no network; signals only within the sandbox), resource limits, and the helper's
//! accounting of the job's memory (`phys_footprint`, since macOS does not enforce RLIMIT_AS) and
//! processes. A process that leaves the helper's process group is still followed through its
//! parent.

use crate::{child_fail, close_from, set_limit, unavailable, Exec, Job, Member, ProbeFixture};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";
const PROC_PGRP_ONLY: u32 = 2;
const PROC_UID_ONLY: u32 = 4;
const PROC_PPID_ONLY: u32 = 6;
/// Read-only system paths the Python runtime and its numerical libraries need.
const SYSTEM_READ: &[&str] = &[
    "/System",
    "/usr/lib",
    "/usr/share",
    "/Library/Apple",
    "/Library/Fonts",
    "/private/var/db/timezone",
    "/private/var/db/dyld",
    "/private/etc/localtime",
    "/dev/null",
    "/dev/zero",
    "/dev/random",
    "/dev/urandom",
];
const SYSTEM_EXEC: &[&str] = &["/usr/bin", "/bin"];

pub fn prepare_supervisor(_parent: libc::pid_t) {
    // macOS has no parent-death signal: the watch loop checks the parent at each poll.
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

/// The processes of the job: the helper's process group and every descendant of the helper.
pub fn members() -> Vec<Member> {
    let me = unsafe { libc::getpid() };
    let mut found: BTreeSet<libc::pid_t> = pids(PROC_PGRP_ONLY, me as u32).into_iter().collect();
    let mut seen = BTreeSet::new();
    let mut pending = vec![me];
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
            if p.is_dir() {
                format!(" (subpath {})", quoted(p))
            } else {
                format!(" (literal {})", quoted(p))
            }
        })
        .collect()
}

/// The Seatbelt profile of a run. Everything not allowed here is refused.
pub fn profile(scratch: &Path, read: &[PathBuf]) -> String {
    let mut readable: Vec<PathBuf> = SYSTEM_READ
        .iter()
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .collect();
    readable.extend(read.iter().cloned());
    let mut executable: Vec<PathBuf> = SYSTEM_EXEC.iter().map(PathBuf::from).collect();
    executable.extend(read.iter().cloned());
    let scratch = quoted(scratch);
    format!(
        "(version 1)\n\
         (deny default)\n\
         (allow process-fork)\n\
         (allow process-exec{exec})\n\
         (allow signal (target same-sandbox))\n\
         (allow process-info* (target same-sandbox))\n\
         (allow sysctl-read)\n\
         (allow ipc-posix-sem)\n\
         (allow file-read-metadata)\n\
         (allow file-read*{read})\n\
         (allow file-read* file-write* (subpath {scratch}))\n\
         (allow file-write-data (literal \"/dev/null\") (literal \"/dev/zero\"))\n\
         (allow file-ioctl (literal \"/dev/null\"))\n",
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
            if let Err(e) = set_limit(resource, value) {
                child_fail(&format!("resource limit {resource}"), e);
            }
        }
        if let Err(e) = std::env::set_current_dir(&self.job.scratch) {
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
