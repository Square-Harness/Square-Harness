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
    sock_filter, BpfProgram, SeccompAction, SeccompCmpArgLen as Len, SeccompCmpOp as Op,
    SeccompCondition as Cond, SeccompFilter, SeccompRule, TargetArch,
};
use std::collections::BTreeMap;
use std::fs;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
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
        // Proportional set size: pages shared after a fork count once for the job, as in a
        // container's memory accounting. Resident size where smaps_rollup is missing.
        let proportional = fs::read_to_string(format!("/proc/{pid}/smaps_rollup"))
            .ok()
            .and_then(|s| {
                s.lines()
                    .find_map(|l| l.strip_prefix("Pss:"))
                    .and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<u64>().ok())
            })
            .map(|kb| kb * 1024);
        let resident = proportional.unwrap_or_else(|| {
            fs::read_to_string(format!("/proc/{pid}/statm"))
                .ok()
                .and_then(|s| {
                    s.split_whitespace()
                        .nth(1)
                        .and_then(|r| r.parse::<u64>().ok())
                })
                .unwrap_or(0)
                * page
        });
        found.push(Member { pid, resident });
    }
    found
}

/// Nothing to do on Linux: the job cannot leave the helper's process group.
pub fn mark(_scratch: &Path) {}
pub fn sweep() {}

/// Bytes of files on the scratch file system that a process of the job still holds open after
/// deleting them (invisible to the folder walk, yet using the disk).
pub fn unlinked_bytes(members: &[Member], device: u64) -> u64 {
    let mut seen = std::collections::BTreeSet::new();
    let mut total = 0;
    for member in members {
        let Ok(fds) = fs::read_dir(format!("/proc/{}/fd", member.pid)) else {
            continue;
        };
        for fd in fds.flatten() {
            let deleted = fs::read_link(fd.path())
                .map(|t| t.as_os_str().as_encoded_bytes().ends_with(b" (deleted)"))
                .unwrap_or(false);
            if !deleted {
                continue;
            }
            if let Ok(meta) = fs::metadata(fd.path()) {
                if meta.is_file() && meta.dev() == device && seen.insert(meta.ino()) {
                    total += meta.blocks() * 512;
                }
            }
        }
    }
    total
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

/// The seccomp programs of a run, applied in this order.
pub struct Filters(Vec<BpfProgram>);

/// New system calls not yet named by the libc crate on every architecture (same numbers on
/// x86_64 and aarch64).
const SYS_FCHMODAT2: i64 = 452;
const SYS_SETXATTRAT: i64 = 463;
const SYS_REMOVEXATTRAT: i64 = 466;

/// On x86_64, x32 system call numbers (bit 30 set) would pass a filter written for the 64-bit
/// numbers: refuse them all first.
#[cfg(target_arch = "x86_64")]
fn no_x32() -> BpfProgram {
    const AUDIT_ARCH_X86_64: u32 = 0xc000_003e;
    let op = |code: u16, jt: u8, jf: u8, k: u32| sock_filter { code, jt, jf, k };
    vec![
        op(0x20, 0, 0, 4),                                // A = arch
        op(0x15, 0, 3, AUDIT_ARCH_X86_64), // not x86_64: allow (the next filter decides)
        op(0x20, 0, 0, 0),                 // A = system call number
        op(0x35, 0, 1, 0x4000_0000),       // x32 number:
        op(0x06, 0, 0, 0x0005_0000 | libc::EPERM as u32), // refuse
        op(0x06, 0, 0, 0x7fff_0000),       // allow
    ]
}

fn program(filter: SeccompFilter) -> Result<BpfProgram, String> {
    filter
        .try_into()
        .map_err(|e| format!("seccomp program: {e:?}"))
}

/// System calls refused with EPERM: everything that reaches outside the job. `protect` are the
/// helper and the program that started it: never signalled, even on kernels without Landlock
/// signal scoping.
fn filter(protect: &[libc::pid_t]) -> Result<Filters, String> {
    let mut rules: BTreeMap<i64, Vec<SeccompRule>> = BTreeMap::new();
    let always = [
        libc::SYS_memfd_create,
        libc::SYS_memfd_secret,
        libc::SYS_inotify_init1,
        libc::SYS_inotify_add_watch,
        libc::SYS_pidfd_send_signal,
        libc::SYS_truncate,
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
        libc::SYS_inotify_init,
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
    // Signals to a process group, to its own group (0) or to every process (kill(-1)) are
    // refused, and so are signals to the helper and its parent; other single processes are
    // reachable only inside the job when Landlock scopes signals (ABI 6).
    let targets = |arg: u8| -> Vec<SeccompRule> {
        let mut list = vec![
            rule(vec![cond(arg, Len::Dword, Op::Eq, 0)]),
            rule(vec![cond(arg, Len::Dword, Op::Gt, 0x7fff_ffff)]),
        ];
        for pid in protect {
            list.push(rule(vec![cond(arg, Len::Dword, Op::Eq, *pid as u64)]));
        }
        list
    };
    rules.insert(libc::SYS_kill, targets(0));
    rules.insert(libc::SYS_tkill, targets(0));
    rules.insert(libc::SYS_tgkill, targets(0));
    rules.insert(libc::SYS_rt_sigqueueinfo, targets(0));
    rules.insert(libc::SYS_rt_tgsigqueueinfo, targets(0));
    // Limits, priorities and memory placement of the calling process only (pid 0): another
    // process's limits (prlimit) or priority would let the job stop or starve the user's
    // programs, which Landlock does not cover.
    let not_self = |arg: u8| rule(vec![cond(arg, Len::Dword, Op::Ne, 0)]);
    for call in [
        libc::SYS_prlimit64,
        libc::SYS_sched_setscheduler,
        libc::SYS_sched_setparam,
        libc::SYS_sched_setattr,
        libc::SYS_migrate_pages,
        libc::SYS_move_pages,
    ] {
        rules.insert(call, vec![not_self(0)]);
    }
    // setpriority(PRIO_PROCESS, 0, n) and ioprio_set(IOPRIO_WHO_PROCESS, 0, n) only.
    rules.insert(
        libc::SYS_setpriority,
        vec![not_self(1), rule(vec![cond(0, Len::Dword, Op::Ne, 0)])],
    );
    rules.insert(
        libc::SYS_ioprio_set,
        vec![not_self(1), rule(vec![cond(0, Len::Dword, Op::Ne, 1)])],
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
    // Landlock does not check changes of mode, owner, extended attributes or times: on a path
    // they would reach the user's files. These calls report success and do nothing, so that
    // shutil.copy and similar keep working inside the scratch folder.
    let mut ignored: BTreeMap<i64, Vec<SeccompRule>> = BTreeMap::new();
    for call in [
        libc::SYS_fchmod,
        libc::SYS_fchmodat,
        SYS_FCHMODAT2,
        libc::SYS_fchown,
        libc::SYS_fchownat,
        libc::SYS_setxattr,
        libc::SYS_lsetxattr,
        libc::SYS_fsetxattr,
        SYS_SETXATTRAT,
        libc::SYS_removexattr,
        libc::SYS_lremovexattr,
        libc::SYS_fremovexattr,
        SYS_REMOVEXATTRAT,
        libc::SYS_utimensat,
    ] {
        ignored.insert(call, vec![]);
    }
    #[cfg(target_arch = "x86_64")]
    for call in [
        libc::SYS_chmod,
        libc::SYS_chown,
        libc::SYS_lchown,
        libc::SYS_utime,
        libc::SYS_utimes,
        libc::SYS_futimesat,
    ] {
        ignored.insert(call, vec![]);
    }
    let ignore = SeccompFilter::new(ignored, SeccompAction::Allow, SeccompAction::Errno(0), ARCH)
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
    #[allow(clippy::vec_init_then_push)]
    let mut programs = Vec::new();
    #[cfg(target_arch = "x86_64")]
    programs.push(no_x32());
    programs.push(program(deny)?);
    programs.push(program(ignore)?);
    programs.push(program(nosys)?);
    Ok(Filters(programs))
}

/// From here on, this process and those it starts can only create sockets that stay on the
/// computer: Unix sockets, and netlink, which programs use to read the network settings. The
/// filter cannot see addresses, so connections to localhost are refused as well.
pub fn refuse_network() -> Result<(), String> {
    let other = |family| cond(0, Len::Dword, Op::Ne, family as u64);
    let rules = BTreeMap::from([
        (
            libc::SYS_socket,
            vec![rule(vec![other(libc::AF_UNIX), other(libc::AF_NETLINK)])],
        ),
        // It can create sockets that no filter sees.
        (libc::SYS_io_uring_setup, vec![]),
    ]);
    let filter = SeccompFilter::new(
        rules,
        SeccompAction::Allow,
        SeccompAction::Errno(libc::EACCES as u32),
        ARCH,
    )
    .map_err(|e| format!("seccomp filter: {e}"))?;
    #[cfg(target_arch = "x86_64")]
    seccompiler::apply_filter(&no_x32()).map_err(|e| format!("seccomp: {e}"))?;
    seccompiler::apply_filter(&program(filter)?).map_err(|e| format!("seccomp: {e}"))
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
fn landlock(scratch: &Path, read: &[PathBuf]) -> Result<Confined, String> {
    let mut readable: Vec<PathBuf> = SYSTEM_READ.iter().map(PathBuf::from).collect();
    readable.extend(read.iter().cloned());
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

fn confine(job: &Job, filters: &Filters, nproc: u64) -> Result<Confined, String> {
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
        if job.command && resource == libc::RLIMIT_CPU {
            continue;
        }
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
    std::env::set_current_dir(job.working_directory())
        .map_err(|e| format!("scratch folder: {e}"))?;
    let confined = landlock(&job.scratch, &job.read)?;
    for program in &filters.0 {
        seccompiler::apply_filter(program).map_err(|e| format!("seccomp: {e}"))?;
    }
    Ok(confined)
}

/// The Landlock ABI of the running kernel (0 without Landlock).
fn landlock_abi() -> i32 {
    // landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION)
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<u8>(),
            0usize,
            1u32,
        )
    };
    abi.max(0) as i32
}

/// The signal system calls, answered by the helper when the kernel cannot scope signals
/// (Landlock before ABI 6): allowed only towards processes of the job.
const SIGNAL_CALLS: [i64; 5] = [
    libc::SYS_kill,
    libc::SYS_tkill,
    libc::SYS_tgkill,
    libc::SYS_rt_sigqueueinfo,
    libc::SYS_rt_tgsigqueueinfo,
];

#[cfg(target_arch = "x86_64")]
const AUDIT_ARCH: u32 = 0xc000_003e;
#[cfg(target_arch = "aarch64")]
const AUDIT_ARCH: u32 = 0xc000_00b7;

/// A filter that hands the signal calls to the helper (SECCOMP_RET_USER_NOTIF).
fn signal_program() -> Vec<libc::sock_filter> {
    let op = |code: u16, jt: u8, jf: u8, k: u32| libc::sock_filter { code, jt, jf, k };
    let n = SIGNAL_CALLS.len() as u8;
    let mut program = vec![
        op(0x20, 0, 0, 4),              // A = arch
        op(0x15, 0, n + 1, AUDIT_ARCH), // another arch: allow (the other filters decide)
        op(0x20, 0, 0, 0),              // A = system call number
    ];
    for (i, call) in SIGNAL_CALLS.iter().enumerate() {
        program.push(op(0x15, n - i as u8, 0, *call as u32));
    }
    program.push(op(0x06, 0, 0, libc::SECCOMP_RET_ALLOW));
    program.push(op(0x06, 0, 0, libc::SECCOMP_RET_USER_NOTIF));
    program
}

/// In the confined child: install the signal filter and send its listener to the helper.
fn hand_signals_to_helper(channel: RawFd) -> Result<(), String> {
    let program = signal_program();
    let fprog = libc::sock_fprog {
        len: program.len() as u16,
        filter: program.as_ptr() as *mut libc::sock_filter,
    };
    let listener = unsafe {
        libc::syscall(
            libc::SYS_seccomp,
            libc::SECCOMP_SET_MODE_FILTER,
            libc::SECCOMP_FILTER_FLAG_NEW_LISTENER,
            &fprog as *const libc::sock_fprog,
        )
    };
    if listener < 0 {
        return Err(format!(
            "seccomp listener: {}",
            std::io::Error::last_os_error()
        ));
    }
    let listener = listener as RawFd;
    unsafe {
        let mut byte = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let space = libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) as usize;
        let mut control = vec![0u8; space];
        let mut message: libc::msghdr = std::mem::zeroed();
        message.msg_iov = &mut iov;
        message.msg_iovlen = 1;
        message.msg_control = control.as_mut_ptr().cast();
        message.msg_controllen = space as _;
        let header = libc::CMSG_FIRSTHDR(&message);
        (*header).cmsg_level = libc::SOL_SOCKET;
        (*header).cmsg_type = libc::SCM_RIGHTS;
        (*header).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<RawFd>() as u32) as _;
        std::ptr::write_unaligned(libc::CMSG_DATA(header).cast::<RawFd>(), listener);
        if libc::sendmsg(channel, &message, 0) != 1 {
            return Err(format!(
                "seccomp listener handoff: {}",
                std::io::Error::last_os_error()
            ));
        }
        libc::close(listener);
    }
    Ok(())
}

/// In the helper: receive the listener the child sent (None when it failed before).
fn receive_listener(channel: &UnixStream) -> Option<OwnedFd> {
    let _ = channel.set_read_timeout(Some(std::time::Duration::from_secs(30)));
    unsafe {
        let mut byte = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let space = libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) as usize;
        let mut control = vec![0u8; space];
        let mut message: libc::msghdr = std::mem::zeroed();
        message.msg_iov = &mut iov;
        message.msg_iovlen = 1;
        message.msg_control = control.as_mut_ptr().cast();
        message.msg_controllen = space as _;
        if libc::recvmsg(channel.as_raw_fd(), &mut message, libc::MSG_CMSG_CLOEXEC) != 1 {
            return None;
        }
        let header = libc::CMSG_FIRSTHDR(&message);
        if header.is_null()
            || (*header).cmsg_level != libc::SOL_SOCKET
            || (*header).cmsg_type != libc::SCM_RIGHTS
        {
            return None;
        }
        let fd = std::ptr::read_unaligned(libc::CMSG_DATA(header).cast::<RawFd>());
        Some(OwnedFd::from_raw_fd(fd))
    }
}

/// Whether `pid` (a process or a thread) belongs to the job: the helper's process group.
fn in_job(pid: libc::pid_t, helper: libc::pid_t) -> bool {
    if pid <= 0 || pid == helper {
        return false;
    }
    fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| {
            stat.rsplit_once(')')
                .and_then(|(_, rest)| rest.split_whitespace().nth(2).map(str::to_string))
        })
        .and_then(|group| group.parse::<libc::pid_t>().ok())
        == Some(helper)
}

/// The helper's answer to every signal call of the job, until the job is gone.
fn answer_signals(listener: OwnedFd, helper: libc::pid_t) {
    loop {
        let mut wait = libc::pollfd {
            fd: listener.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        if unsafe { libc::poll(&mut wait, 1, -1) } < 0 {
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return;
        }
        if wait.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
            return;
        }
        let mut request: libc::seccomp_notif = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::ioctl(
                listener.as_raw_fd(),
                libc::SECCOMP_IOCTL_NOTIF_RECV,
                &mut request,
            )
        } != 0
        {
            continue; // Interrupted, or the caller died meanwhile.
        }
        // kill, tkill, tgkill and the rt_* calls all name the target first.
        let target = request.data.args[0] as u32 as i32;
        let allowed = in_job(target, helper);
        let mut response = libc::seccomp_notif_resp {
            id: request.id,
            val: 0,
            error: if allowed { 0 } else { -libc::EPERM },
            flags: if allowed {
                libc::SECCOMP_USER_NOTIF_FLAG_CONTINUE as u32
            } else {
                0
            },
        };
        unsafe {
            libc::ioctl(
                listener.as_raw_fd(),
                libc::SECCOMP_IOCTL_NOTIF_SEND,
                &mut response,
            )
        };
    }
}

/// Prepared in the helper before `fork`.
pub struct Launch {
    job: Job,
    exec: Exec,
    filters: Filters,
    nproc: u64,
    /// (child end, helper end) when the helper answers the job's signals.
    signals: Option<(UnixStream, UnixStream)>,
}

impl Launch {
    pub fn new(job: &Job) -> Self {
        let filters = filter(&unsafe { [libc::getpid(), libc::getppid()] })
            .unwrap_or_else(|e| unavailable(&e));
        let exec = Exec::new(
            &job.program,
            job.program.as_os_str().as_encoded_bytes(),
            &job.arguments,
            &job.environment(),
        );
        let nproc = user_tasks() + job.processes + 64;
        let signals = if job.vet_signals || landlock_abi() < 6 {
            Some(UnixStream::pair().unwrap_or_else(|e| unavailable(&format!("socketpair: {e}"))))
        } else {
            None
        };
        Launch {
            job: job.clone(),
            exec,
            filters,
            nproc,
            signals,
        }
    }

    /// In the helper after `fork`: answer the job's signal calls from a thread.
    pub fn after_fork(&mut self, helper: libc::pid_t) {
        if let Some((child_end, helper_end)) = self.signals.take() {
            drop(child_end);
            match receive_listener(&helper_end) {
                Some(listener) => {
                    std::thread::spawn(move || answer_signals(listener, helper));
                }
                None => {
                    // The child failed before it could hand over (it reports why and exits).
                }
            }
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
        if let Some((child_end, _)) = &self.signals {
            if let Err(e) = hand_signals_to_helper(child_end.as_raw_fd()) {
                child_fail("signal check", e);
            }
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
    let filters =
        filter(&unsafe { [libc::getpid(), libc::getppid()] }).unwrap_or_else(|e| unavailable(&e));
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
                // Before ABI 6 the helper answers each signal of a run (see answer_signals).
                value["signals_scoped"] = true.into();
                value["signals_by"] = if confined.signals_scoped {
                    "landlock"
                } else {
                    "helper"
                }
                .into();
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
    for key in [
        "landlock_abi",
        "signals_scoped",
        "signals_by",
        "tcp_restricted",
    ] {
        if let Some(value) = attempts.as_object_mut().and_then(|o| o.remove(key)) {
            extra[key] = value;
        }
    }
    fixture.verdict(attempts, extra)
}
