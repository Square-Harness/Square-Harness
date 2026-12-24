// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Only the explicit approval path uses a host shell. Restricted plans supply
//! a specific executable and environment and share process supervision.

use std::fs::File;
use std::io::{self, Read, Seek, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// Everything stays allowed but the network. Servers on this computer are out too: a proxy or a
/// VPN client among them would lead to the internet. Seatbelt refuses programs that change user,
/// such as `ps`. That one and `top` run outside it, since neither can connect anywhere.
#[cfg(target_os = "macos")]
const OFFLINE: &str = r#"(version 1)
(allow default)
(deny network*)
(allow network* (local unix-socket) (remote unix-socket))
(deny network-outbound (literal "/private/var/run/mDNSResponder"))
(allow process-exec* (with no-sandbox) (literal "/bin/ps") (literal "/usr/bin/top"))"#;

/// The shell. With `offline`, the sandbox helper of the app, neither it nor anything it starts can
/// use the network. A service that already runs, such as Docker, can still do so when asked.
fn shell(offline: Option<&Path>) -> Command {
    let Some(_helper) = offline else {
        return Command::new("/bin/sh");
    };
    #[cfg(target_os = "macos")]
    let (program, arguments) = (Path::new("/usr/bin/sandbox-exec"), ["-p", OFFLINE]);
    #[cfg(not(target_os = "macos"))]
    let (program, arguments) = (_helper, ["offline", "--"]);
    let mut command = Command::new(program);
    command.args(arguments).arg("/bin/sh");
    command
}

pub fn run(
    command: &str,
    cwd: &File,
    path_env: &str,
    offline: Option<&Path>,
    cancel: &AtomicBool,
    output: impl Fn(&str, &[u8]) + Sync,
) -> Result<i32, String> {
    if command.trim().is_empty() || command.contains('\0') {
        return Err("Invalid shell command.".into());
    }
    if cancel.load(Ordering::Acquire) {
        return Err("Command cancelled.".into());
    }
    let child =
        spawn(command, cwd, path_env, offline).map_err(|e| format!("Cannot start /bin/sh: {e}"))?;
    run_child(child, cancel, output)
}

/// The caller must provide a fully specified operation with its own isolation.
pub fn run_process(
    command: Command,
    cancel: &AtomicBool,
    output: impl Fn(&str, &[u8]) + Sync,
) -> Result<i32, String> {
    run_input(command, Stdio::null(), cancel, output)
}

/// The same, with something to read on its standard input.
pub fn run_input(
    mut command: Command,
    input: Stdio,
    cancel: &AtomicBool,
    output: impl Fn(&str, &[u8]) + Sync,
) -> Result<i32, String> {
    if cancel.load(Ordering::Acquire) {
        return Err("Command cancelled.".into());
    }
    let signals = crate::termination_set();
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() < 0
                || libc::sigprocmask(libc::SIG_UNBLOCK, &signals, std::ptr::null_mut()) < 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command
        .stdin(input)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot start the restricted command: {e}"))?;
    run_child(child, cancel, output)
}

fn run_child(
    mut child: Child,
    cancel: &AtomicBool,
    output: impl Fn(&str, &[u8]) + Sync,
) -> Result<i32, String> {
    let result = supervise(&mut child, cancel, output);
    if result.is_err() && matches!(child.try_wait(), Ok(None)) {
        // A pipe error must not leave the command running.
        unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
        let _ = child.wait();
    }
    result.map_err(|e| e.to_string())
}

/// What a program of the user's finds around it: their own settings, no question it could wait on, and nothing that Square
/// itself inherited beyond these names.
pub fn user_environment(command: &mut Command, path_env: &str) {
    command
        .env_clear()
        .env("PATH", path_env)
        .env("TERM", "dumb")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("SSH_ASKPASS_REQUIRE", "never");
    for name in [
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TMPDIR",
        "LANG",
        "LANGUAGE",
        "LC_ALL",
        "LC_CTYPE",
        "LC_MESSAGES",
        "LC_TIME",
        "LC_NUMERIC",
        "LC_COLLATE",
        "TZ",
        "SSH_AUTH_SOCK",
        "SSH_AGENT_PID",
        "SECURITYSESSIONID",
        "GNOME_KEYRING_CONTROL",
        "DBUS_SESSION_BUS_ADDRESS",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
        "XDG_CONFIG_HOME",
        "XDG_CONFIG_DIRS",
        "XDG_CACHE_HOME",
        "XDG_DATA_HOME",
        "XDG_DATA_DIRS",
        "XDG_STATE_HOME",
        "XDG_CURRENT_DESKTOP",
        "XDG_SESSION_TYPE",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
}

fn spawn(command: &str, cwd: &File, path_env: &str, offline: Option<&Path>) -> io::Result<Child> {
    // Keep the command out of process listings and stdin. The private file is
    // already unlinked before we write, and the shell sees the original bytes.
    let mut script = tempfile::tempfile_in("/tmp")?;
    script.write_all(command.as_bytes())?;
    script.rewind()?;
    let fd = script.as_raw_fd();
    let directory = cwd.as_raw_fd();
    let mut shell = shell(offline);
    shell
        .arg(format!("/dev/fd/{fd}"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    user_environment(&mut shell, path_env);
    let signals = crate::termination_set();
    // Only async-signal-safe operations between fork and exec. Enter the pinned
    // directory without resolving its path again. Clear CLOEXEC for this script
    // in the child alone, never in the multithreaded launcher.
    unsafe {
        shell.pre_exec(move || {
            if libc::setsid() < 0
                || libc::fchdir(directory) < 0
                || libc::sigprocmask(libc::SIG_UNBLOCK, &signals, std::ptr::null_mut()) < 0
                || libc::fcntl(fd, libc::F_SETFD, 0) < 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    shell.spawn()
}

fn supervise(
    child: &mut Child,
    cancel: &AtomicBool,
    output: impl Fn(&str, &[u8]),
) -> io::Result<i32> {
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let mut pipes = [stdout.as_raw_fd(), stderr.as_raw_fd()].map(|fd| libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    });
    let mut streams: [(&str, &mut dyn Read); 2] =
        [("stdout", &mut stdout), ("stderr", &mut stderr)];
    let mut buffer = [0; 16 * 1024];
    let mut stopping = false;
    // Once both pipes are closed nothing announces the end, which is most often there already.
    let mut pause = 1;
    loop {
        let finished = exited(child)?;
        if !finished && !stopping && cancel.load(Ordering::Acquire) {
            // Keep the session leader unreaped until after the final signal.
            // Its PID cannot be reused as another process group's ID meanwhile.
            let group = -(child.id() as i32);
            unsafe { libc::kill(group, libc::SIGTERM) };
            std::thread::sleep(Duration::from_millis(250));
            unsafe { libc::kill(group, libc::SIGKILL) };
            // Still drain queued output. A late stop or a TERM handler can
            // leave us with an ordinary exit code, which is authoritative.
            stopping = true;
            continue;
        }
        if !finished {
            let wait = if pipes.iter().all(|pipe| pipe.fd < 0) {
                pause = (pause * 2).min(40);
                pause
            } else {
                40
            };
            let ready = unsafe { libc::poll(pipes.as_mut_ptr(), pipes.len() as _, wait) };
            if ready < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
        }
        for (pipe, (name, reader)) in pipes.iter_mut().zip(&mut streams) {
            if pipe.fd < 0 || (!finished && pipe.revents == 0) {
                continue;
            }
            // A background job can inherit a pipe and keep writing indefinitely.
            // On exit drain just the queued bytes, never wait for another writer.
            let mut available: libc::c_int = 0;
            if unsafe { libc::ioctl(pipe.fd, libc::FIONREAD, &mut available) } < 0 {
                return Err(io::Error::last_os_error());
            }
            if available == 0 {
                pipe.fd = -1;
                continue;
            }
            let mut remaining = available as usize;
            while remaining > 0 {
                let size = remaining.min(buffer.len());
                match reader.read(&mut buffer[..size]) {
                    Ok(0) => break,
                    Ok(count) => {
                        output(name, &buffer[..count]);
                        remaining -= count;
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => return Err(e),
                }
                if !finished {
                    break; // Let the other stream and Stop make progress.
                }
            }
        }
        if finished {
            // The script has ended, and so does its job. Processes it left in its
            // group (`server &`) would have no Stop: end them before reaping the
            // leader, whose zombie keeps the group ID from being reused.
            unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
            let status = child.wait()?;
            if stopping && matches!(status.signal(), Some(libc::SIGTERM | libc::SIGKILL)) {
                return Err(io::Error::other("Command cancelled."));
            }
            return Ok(status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)));
        }
    }
}

/// Whether the shell has exited, leaving it unreaped.
fn exited(child: &Child) -> io::Result<bool> {
    // While the shell runs, Linux reports signal 0 and macOS leaves the zeroed record as is.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let options = libc::WEXITED | libc::WNOHANG | libc::WNOWAIT;
    if unsafe { libc::waitid(libc::P_PID, child.id() as libc::id_t, &mut info, options) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info.si_signo == libc::SIGCHLD)
}
