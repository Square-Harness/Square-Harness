// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Linux confinement: Landlock (files, TCP, and on kernels with ABI 6 signals and abstract Unix
//! sockets) plus a seccomp filter (no sockets, namespaces, tracing, process-group changes or
//! kernel-wide calls), resource limits and CPU affinity, applied in the forked child before it
//! executes the program.

use crate::{child_fail, close_from, set_limit, unavailable, Exec, Job, Member, ProbeFixture};
use landlock::{
    path_beneath_rules, Access, AccessFs, AccessNet, CompatLevel, Compatible, LandlockStatus,
    Ruleset, RulesetAttr, RulesetCreatedAttr, RulesetStatus, Scope, ABI,
};
use seccompiler::{
    BpfProgram, SeccompAction, SeccompCmpArgLen as Len, SeccompCmpOp as Op,
    SeccompCondition as Cond, SeccompFilter, SeccompRule, TargetArch,
};
use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

const LATEST: ABI = ABI::V6;
/// Read-only system paths the Python runtime and its numerical libraries need.
const SYSTEM_READ: &[&str] = &[
    "/usr",
    "/lib",
    "/lib64",
    "/lib32",
    "/etc/ld.so.cache",
    "/etc/localtime",
    "/etc/fonts",
    "/proc/cpuinfo",
    "/proc/meminfo",
    "/proc/stat",
    "/sys/devices/system/cpu",
];
const DEVICES: &[&str] = &["/dev/null", "/dev/zero", "/dev/urandom", "/dev/random"];

#[cfg(target_arch = "x86_64")]
const ARCH: TargetArch = TargetArch::x86_64;
#[cfg(target_arch = "aarch64")]
const ARCH: TargetArch = TargetArch::aarch64;

pub fn prepare_supervisor(parent: libc::pid_t) {
    unsafe {
        // If the harness dies, the helper is told (SIGTERM) and removes the job.
        libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
        // Orphaned processes of the job come back to the helper, which reaps them.
        libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1);
        if libc::getppid() != parent {
            unavailable("the caller ended");
        }
    }
}

/// The processes of the job: the helper's process group, without the helper.
pub fn members() -> Vec<Member> {
    let me = unsafe { libc::getpid() };
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) }.max(4096) as u64;
    let mut found = Vec::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return found;
    };
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<libc::pid_t>().ok())
        else {
            continue;
        };
        if pid == me {
            continue;
        }
        let Ok(stat) = fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        // Fields after the command name, which is in parentheses and may contain anything.
        let Some(rest) = stat.rsplit_once(')').map(|(_, r)| r) else {
            continue;
        };
        let fields: Vec<&str> = rest.split_whitespace().collect();
        // state ppid pgrp ...: pgrp is the third field after the name.
        if fields.get(2).and_then(|f| f.parse::<libc::pid_t>().ok()) != Some(me) {
            continue;
        }
        // A zombie holds no memory; it is reaped by its parent or by the helper.
        if fields.first() == Some(&"Z") {
            continue;
        }
        let resident = fs::read_to_string(format!("/proc/{pid}/statm"))
            .ok()
            .and_then(|s| {
                s.split_whitespace()
                    .nth(1)
                    .and_then(|r| r.parse::<u64>().ok())
            })
            .unwrap_or(0)
            * page;
        found.push(Member { pid, resident });
    }
    found
}

/// Tasks (threads) this user runs now: RLIMIT_NPROC counts all of them, so the job's
/// allowance is added on top.
fn user_tasks() -> u64 {
    let uid = unsafe { libc::getuid() };
    let mut total = 0;
    let Ok(entries) = fs::read_dir("/proc") else {
        return 0;
    };
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_str()
            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_digit()))
        {
            continue;
        }
        if entry.metadata().map(|m| m.uid()).ok() != Some(uid) {
            continue;
        }
        if let Ok(status) = fs::read_to_string(entry.path().join("status")) {
            total += status
                .lines()
                .find_map(|l| l.strip_prefix("Threads:"))
                .and_then(|n| n.trim().parse::<u64>().ok())
                .unwrap_or(1);
        }
    }
    total
}

fn rule(conditions: Vec<Cond>) -> SeccompRule {
    SeccompRule::new(conditions).expect("valid seccomp rule")
}

fn cond(arg: u8, len: Len, op: Op, value: u64) -> Cond {
    Cond::new(arg, len, op, value).expect("valid seccomp condition")
}

/// System calls refused with EPERM: everything that reaches outside the job.
fn filter() -> Result<(BpfProgram, BpfProgram), String> {
    let mut rules: BTreeMap<i64, Vec<SeccompRule>> = BTreeMap::new();
    let always = [
        libc::SYS_socket,
        libc::SYS_ptrace,
        libc::SYS_process_vm_readv,
        libc::SYS_process_vm_writev,
        libc::SYS_mount,
        libc::SYS_umount2,
        libc::SYS_pivot_root,
        libc::SYS_chroot,
        libc::SYS_unshare,
        libc::SYS_setns,
        libc::SYS_bpf,
        libc::SYS_keyctl,
        libc::SYS_add_key,
        libc::SYS_request_key,
        libc::SYS_perf_event_open,
        libc::SYS_setsid,
        libc::SYS_setpgid,
        libc::SYS_sched_setaffinity,
        libc::SYS_io_uring_setup,
        libc::SYS_io_uring_enter,
        libc::SYS_io_uring_register,
        libc::SYS_userfaultfd,
        libc::SYS_kexec_load,
        libc::SYS_kexec_file_load,
        libc::SYS_init_module,
        libc::SYS_finit_module,
        libc::SYS_delete_module,
        libc::SYS_open_by_handle_at,
        libc::SYS_name_to_handle_at,
        libc::SYS_fanotify_init,
        libc::SYS_pidfd_getfd,
        libc::SYS_quotactl,
        libc::SYS_swapon,
        libc::SYS_swapoff,
        libc::SYS_reboot,
        libc::SYS_acct,
        libc::SYS_syslog,
        libc::SYS_vhangup,
        libc::SYS_personality,
        libc::SYS_open_tree,
        libc::SYS_move_mount,
        libc::SYS_fsopen,
        libc::SYS_fsconfig,
        libc::SYS_fsmount,
        libc::SYS_fspick,
        libc::SYS_mount_setattr,
    ];
    for call in always {
        rules.insert(call, vec![]);
    }
    #[cfg(target_arch = "x86_64")]
    for call in [
        libc::SYS_iopl,
        libc::SYS_ioperm,
        libc::SYS_modify_ldt,
        libc::SYS_uselib,
    ] {
        rules.insert(call, vec![]);
    }
    // Connected Unix stream pairs only (multiprocessing pipes); no datagram pair could be
    // pointed at a socket of the desktop session.
    rules.insert(
        libc::SYS_socketpair,
        vec![
            rule(vec![cond(0, Len::Dword, Op::Ne, libc::AF_UNIX as u64)]),
            rule(vec![cond(
                1,
                Len::Dword,
                Op::MaskedEq(0xf),
                libc::SOCK_DGRAM as u64,
            )]),
            rule(vec![cond(
                1,
                Len::Dword,
                Op::MaskedEq(0xf),
                libc::SOCK_SEQPACKET as u64,
            )]),
            rule(vec![cond(
                1,
                Len::Dword,
                Op::MaskedEq(0xf),
                libc::SOCK_RAW as u64,
            )]),
        ],
    );
    // No new namespace through clone (clone3 is answered "not implemented" below, so the C
    // library falls back to clone, whose flags can be checked).
    let namespaces = [
        libc::CLONE_NEWUSER,
        libc::CLONE_NEWNS,
        libc::CLONE_NEWPID,
        libc::CLONE_NEWNET,
        libc::CLONE_NEWUTS,
        libc::CLONE_NEWIPC,
        libc::CLONE_NEWCGROUP,
    ];
    rules.insert(
        libc::SYS_clone,
        namespaces
            .iter()
            .map(|flag| {
                rule(vec![cond(
                    0,
                    Len::Qword,
                    Op::MaskedEq(*flag as u64),
                    *flag as u64,
                )])
            })
            .collect(),
    );
    // Signals to a process group or to every process (kill(-1)) are refused; single processes
    // are reachable only inside the job when Landlock scopes signals (ABI 6).
    rules.insert(
        libc::SYS_kill,
        vec![rule(vec![cond(0, Len::Dword, Op::Gt, 0x7fff_ffff)])],
    );
    // No typing into a terminal.
    rules.insert(
        libc::SYS_ioctl,
        vec![rule(vec![cond(
            1,
            Len::Dword,
            Op::Eq,
            libc::TIOCSTI as u64,
        )])],
    );
    let deny = SeccompFilter::new(
        rules,
        SeccompAction::Allow,
        SeccompAction::Errno(libc::EPERM as u32),
        ARCH,
    )
    .map_err(|e| format!("seccomp filter: {e}"))?;
    let mut later = BTreeMap::new();
    later.insert(libc::SYS_clone3, vec![]);
    let nosys = SeccompFilter::new(
        later,
        SeccompAction::Allow,
        SeccompAction::Errno(libc::ENOSYS as u32),
        ARCH,
    )
    .map_err(|e| format!("seccomp filter: {e}"))?;
    Ok((
        deny.try_into()
            .map_err(|e| format!("seccomp program: {e:?}"))?,
        nosys
            .try_into()
            .map_err(|e| format!("seccomp program: {e:?}"))?,
    ))
}

/// What the confinement achieved on this kernel.
pub struct Confined {
    pub abi: i32,
    pub signals_scoped: bool,
    pub tcp_restricted: bool,
}

fn abi_number(status: &LandlockStatus) -> i32 {
    match status {
        LandlockStatus::Available {
            effective_abi,
            kernel_abi,
        } => kernel_abi.unwrap_or(*effective_abi as i32),
        _ => 0,
    }
}

/// Landlock for this process (and what it executes): read the given paths and the system
/// runtime, write and read the scratch folder (no execution there), nothing else.
fn landlock(scratch: &Path, read: &[PathBuf], own_proc: &Path) -> Result<Confined, String> {
    let mut readable: Vec<PathBuf> = SYSTEM_READ.iter().map(PathBuf::from).collect();
    readable.extend(read.iter().cloned());
    readable.push(own_proc.to_path_buf());
    readable.retain(|p| p.exists());
    let devices: Vec<PathBuf> = DEVICES
        .iter()
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .collect();
    let status = Ruleset::default()
        .set_compatibility(CompatLevel::BestEffort)
        .handle_access(AccessFs::from_all(LATEST))
        .and_then(|r| r.handle_access(AccessNet::from_all(LATEST)))
        .and_then(|r| r.scope(Scope::from_all(LATEST)))
        .and_then(|r| r.create())
        .and_then(|r| r.add_rules(path_beneath_rules(&readable, AccessFs::from_read(LATEST))))
        .and_then(|r| {
            r.add_rules(path_beneath_rules(
                &devices,
                AccessFs::ReadFile | AccessFs::WriteFile,
            ))
        })
        .and_then(|r| {
            r.add_rules(path_beneath_rules(
                [scratch],
                AccessFs::from_all(LATEST) & !AccessFs::Execute,
            ))
        })
        .and_then(|r| r.restrict_self())
        .map_err(|e| format!("Landlock: {e}"))?;
    if status.ruleset == RulesetStatus::NotEnforced {
        return Err(
            "Landlock is not available in this kernel (Linux 5.13 or later with Landlock \
                    enabled is needed)"
                .into(),
        );
    }
    if !status.no_new_privs {
        return Err("no_new_privs could not be set".into());
    }
    let abi = abi_number(&status.landlock);
    Ok(Confined {
        abi,
        signals_scoped: abi >= 6,
        tcp_restricted: abi >= 4,
    })
}

fn confine(job: &Job, filters: &(BpfProgram, BpfProgram), nproc: u64) -> Result<Confined, String> {
    let limits = [
        (libc::RLIMIT_AS, job.address_space_bytes()),
        (libc::RLIMIT_CPU, job.cpu_seconds),
        (libc::RLIMIT_FSIZE, job.disk_mb * 1024 * 1024),
        (libc::RLIMIT_NOFILE, 256),
        (libc::RLIMIT_CORE, 0),
        (libc::RLIMIT_NPROC, nproc),
        (libc::RLIMIT_MEMLOCK, 64 * 1024),
    ];
    for (resource, value) in limits {
        set_limit(resource as libc::c_int, value)
            .map_err(|e| format!("resource limit {resource}: {e}"))?;
    }
    // At most `cpus` processors (rounded up), chosen from the allowed ones by process number so
    // that concurrent runs spread out.
    unsafe {
        let mut allowed: libc::cpu_set_t = std::mem::zeroed();
        if libc::sched_getaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &mut allowed) == 0 {
            let cpus: Vec<usize> = (0..libc::CPU_SETSIZE as usize)
                .filter(|c| libc::CPU_ISSET(*c, &allowed))
                .collect();
            let want = (job.threads() as usize).min(cpus.len()).max(1);
            if want < cpus.len() {
                let start = libc::getpid() as usize % cpus.len();
                let mut chosen: libc::cpu_set_t = std::mem::zeroed();
                for i in 0..want {
                    libc::CPU_SET(cpus[(start + i) % cpus.len()], &mut chosen);
                }
                libc::sched_setaffinity(0, std::mem::size_of::<libc::cpu_set_t>(), &chosen);
            }
        }
    }
    std::env::set_current_dir(&job.scratch).map_err(|e| format!("scratch folder: {e}"))?;
    let own_proc = PathBuf::from(format!("/proc/{}", unsafe { libc::getpid() }));
    let confined = landlock(&job.scratch, &job.read, &own_proc)?;
    seccompiler::apply_filter(&filters.0).map_err(|e| format!("seccomp: {e}"))?;
    seccompiler::apply_filter(&filters.1).map_err(|e| format!("seccomp: {e}"))?;
    Ok(confined)
}

/// Prepared in the helper before `fork`.
pub struct Launch {
    job: Job,
    exec: Exec,
    filters: (BpfProgram, BpfProgram),
    nproc: u64,
}

impl Launch {
    pub fn new(job: &Job) -> Self {
        let filters = filter().unwrap_or_else(|e| unavailable(&e));
        let exec = Exec::new(
            &job.program,
            job.program.as_os_str().as_encoded_bytes(),
            &job.arguments,
            &job.environment(),
        );
        let nproc = user_tasks() + job.processes + 64;
        Launch {
            job: job.clone(),
            exec,
            filters,
            nproc,
        }
    }

    pub fn start_in_child(&self, helper: libc::pid_t) -> ! {
        unsafe {
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            if libc::getppid() != helper {
                libc::_exit(crate::UNAVAILABLE);
            }
        }
        if let Err(e) = confine(&self.job, &self.filters, self.nproc) {
            child_fail("confinement", e);
        }
        close_from(3);
        let error = self.exec.exec();
        child_fail(
            &format!("cannot start {}", self.job.program.display()),
            error,
        )
    }
}

pub fn probe(job: &Job) -> serde_json::Value {
    let fixture = ProbeFixture::new(&job.scratch).unwrap_or_else(|e| unavailable(&e));
    let filters = filter().unwrap_or_else(|e| unavailable(&e));
    let mut pipe = [0; 2];
    if unsafe { libc::pipe(pipe.as_mut_ptr()) } != 0 {
        unavailable("pipe");
    }
    let parent = unsafe { libc::getpid() };
    let nproc = user_tasks() + job.processes + 64;
    let mut inner = job.clone();
    inner.scratch = fixture.inside.clone();
    let child = unsafe { libc::fork() };
    if child == 0 {
        unsafe { libc::close(pipe[0]) };
        let report = match confine(&inner, &filters, nproc) {
            Ok(confined) => {
                let mut value =
                    crate::probe_attempts(&fixture.outside, &fixture.inside, Some(parent));
                value["landlock_abi"] = confined.abi.into();
                value["signals_scoped"] = confined.signals_scoped.into();
                value["tcp_restricted"] = confined.tcp_restricted.into();
                value
            }
            Err(e) => serde_json::json!({"error": e}),
        };
        let text = report.to_string();
        unsafe {
            libc::write(pipe[1], text.as_ptr().cast(), text.len());
            libc::_exit(0)
        }
    }
    unsafe { libc::close(pipe[1]) };
    let mut output = Vec::new();
    {
        use std::io::Read;
        use std::os::fd::FromRawFd;
        let mut reader = unsafe { fs::File::from_raw_fd(pipe[0]) };
        let _ = reader.read_to_end(&mut output);
    }
    let mut code = 0;
    unsafe { libc::waitpid(child, &mut code, 0) };
    let mut attempts: serde_json::Value =
        serde_json::from_slice(&output).unwrap_or(serde_json::json!({}));
    if let Some(error) = attempts.get("error").and_then(|e| e.as_str()) {
        return serde_json::json!({"ok": false, "system": "linux", "reason": error});
    }
    let mut extra = serde_json::json!({
        "kernel": fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default().trim(),
    });
    for key in ["landlock_abi", "signals_scoped", "tcp_restricted"] {
        if let Some(value) = attempts.as_object_mut().and_then(|o| o.remove(key)) {
            extra[key] = value;
        }
    }
    fixture.verdict(attempts, extra)
}
