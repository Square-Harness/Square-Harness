// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Starts and supervises the bundled harness (`python3.12 -I -B -u -m square_desktop --gui …`).
//!
//! - Python is spawned from one long-lived supervisor thread. On Linux, PR_SET_PDEATHSIG fires
//!   when the *spawning thread* exits, so that thread waits for the child for its whole life.
//! - stdout and stderr are read for the process's whole life. If they were not, the 64 KB pipe
//!   buffer would fill, Python would block on its next print, and the interface would freeze.
//! - A PID file lets the next launch stop a harness left behind by a crash or force-quit, which
//!   would otherwise keep the port and the workspace lock.
//! - The bundled child receives its API key once over an unnamed socket pair.
use crate::contract::LaunchContract;
use crate::logfile::Log;
use crate::secret::{self, RuntimeFile};
use crate::settings::{Paths, Provider};
use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use url::Url;

pub const PREFERRED_PORT: u16 = 8790;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
/// `Hub.shutdown(wait=20)` in mathagent/gui/hub.py, plus margin for the server to finish.
pub const STOP_TIMEOUT: Duration = Duration::from_secs(25);

pub enum Event {
    /// The interface is ready at this authenticated address (contains the session token).
    Ready(Url),
    /// The process ended without being asked to.
    Exited { code: Option<i32> },
    /// It could not be started, or did not become ready in time.
    Failed(String),
    /// A requested stop completed.
    Stopped,
}

pub struct Launch {
    pub commands: Option<std::os::unix::net::UnixStream>,
    pub workspace: PathBuf,
    pub path_env: Arc<OnceLock<String>>,
    pub ssl_cert_file: Option<PathBuf>,
    pub provider: Provider,
    pub catalog: Option<(String, Vec<serde_json::Value>)>,
    pub api_key: Option<String>,
    /// Port to pass to `--gui-port` (`None` uses `PREFERRED_PORT`; `Some(0)` picks any free port).
    pub port: Option<u16>,
    /// The app's TinyTeX binaries, put first on PATH with automatic package installation
    /// (None: the LaTeX already on the computer, if any).
    pub tex_bin: Option<PathBuf>,
}

enum Message {
    Stop,
    Ready(Url),
}

/// Only the supervisor owns and signals the child. Stop requests can be queued
/// as soon as the worker exists, even before it has resolved PATH or spawned.
pub struct Running {
    control: mpsc::Sender<Message>,
    thread: JoinHandle<()>,
}

impl Running {
    pub fn request_stop(&self) {
        let _ = self.control.send(Message::Stop);
    }

    pub fn wait(self) {
        let _ = self.thread.join();
    }
}

pub struct Harness {
    paths: Paths,
    pub log: Arc<Log>,
}

impl Harness {
    pub fn new(paths: Paths) -> Harness {
        let log = Arc::new(Log::new(paths.log_file()));
        Harness { paths, log }
    }

    pub fn start(
        self: &Arc<Self>,
        launch: Launch,
        notify: impl Fn(Event) + Send + 'static,
    ) -> std::io::Result<Running> {
        let (control, inbox) = mpsc::channel();
        let readiness = control.clone();
        let harness = Arc::clone(self);
        let thread = std::thread::Builder::new()
            .name("harness-supervisor".into())
            .spawn(move || {
                let event = harness.supervise(launch, inbox, readiness, &notify);
                notify(event);
            })?;
        Ok(Running { control, thread })
    }

    fn supervise(
        &self,
        launch: Launch,
        inbox: mpsc::Receiver<Message>,
        readiness: mpsc::Sender<Message>,
        notify: &impl Fn(Event),
    ) -> Event {
        self.log.clear_tail();
        secret::cleanup_stale_runtime_files(&self.paths);
        if matches!(inbox.try_recv(), Ok(Message::Stop)) {
            return Event::Stopped;
        }
        let path_env = launch.path_env.get_or_init(crate::shellpath::resolve);
        if matches!(inbox.try_recv(), Ok(Message::Stop)) {
            return Event::Stopped;
        }
        stop_orphan(&self.paths, &self.log);
        let interpreter = self.paths.interpreter();
        if !interpreter.is_file() {
            return Event::Failed(format!(
                "The bundled Python is missing ({}). In a development checkout, run cargo xtask python <target> from desktop/.",
                interpreter.display()
            ));
        }
        let contract = match LaunchContract::load(&self.paths.launch_contract()) {
            Ok(contract) => contract,
            Err(error) => return Event::Failed(error),
        };
        if let Err(error) = std::fs::create_dir_all(&launch.workspace) {
            return Event::Failed(format!(
                "Cannot create the workspace folder {}: {error}",
                launch.workspace.display()
            ));
        }
        if matches!(inbox.try_recv(), Ok(Message::Stop)) {
            return Event::Stopped;
        }
        let (arguments, key_env) = contract.profile(launch.provider);
        let key_channel = match launch
            .api_key
            .as_ref()
            .map(|_| UnixStream::pair())
            .transpose()
        {
            Ok(channel) => channel,
            Err(error) => {
                return Event::Failed(format!("Cannot open the credential channel: {error}"))
            }
        };
        let port = launch.port.unwrap_or(PREFERRED_PORT);
        let mut command = Command::new(&interpreter);
        command
            .args(["-I", "-B", "-u", "-m", "square_desktop"])
            .args(arguments)
            .args(["--gui-port", &port.to_string()])
            .arg("--workspace")
            .arg(&launch.workspace)
            .current_dir(&launch.workspace)
            .stdin(
                launch
                    .commands
                    .map(|s| Stdio::from(std::os::fd::OwnedFd::from(s)))
                    .unwrap_or_else(Stdio::null),
            )
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        contract.scrub_environment(&mut command);
        let _catalog = match (launch.provider, launch.catalog) {
            (Provider::Mistral, Some((model, models))) => {
                let file = match RuntimeFile::catalog(&self.paths, &models) {
                    Ok(file) => file,
                    Err(error) => {
                        return Event::Failed(format!("Cannot write the model catalog: {error}"))
                    }
                };
                command.arg(format!("--model={model}"));
                command.env("MISTRAL_CATALOG_FILE", file.path());
                Some(file)
            }
            (Provider::OpenRouter, None) => None,
            _ => {
                return Event::Failed(
                    "The selected provider and model catalog do not match.".into(),
                )
            }
        };
        // A launch from a server operator's terminal is still a personal desktop session.
        command.env_remove("SH_DEEPINFRA_REASONING_EFFORT");
        command.env_remove("SH_DEEPINFRA_QUOTA_FILE");
        match &launch.tex_bin {
            Some(bin) => {
                command.env("PATH", format!("{}:{path_env}", bin.display()));
                command.env("SQUARE_TEX_BIN", bin);
                command.env("SQUARE_TEX_AUTOINSTALL", "1");
            }
            None => {
                command.env("PATH", path_env);
                command.env_remove("SQUARE_TEX_BIN");
                command.env_remove("SQUARE_TEX_AUTOINSTALL");
            }
        }
        for (name, value) in &contract.desktop_environment {
            command.env(name, value);
        }
        // Python Lab runs under the app's own sandbox helper (the contract selects the backend).
        command.env("SQUARE_SANDBOX_HELPER", self.paths.sandbox_helper());
        command.env("SQUARE_SANDBOX_ROOT", self.paths.sandbox_root());
        let key_fd = key_channel.as_ref().map(|(reader, _)| reader.as_raw_fd());
        if let Some(fd) = key_fd {
            command.env(key_env, fd.to_string());
        }
        if let Some(file) = &launch.ssl_cert_file {
            command.env("SSL_CERT_FILE", file);
        }
        unsafe {
            command.pre_exec(move || {
                // Both sockets are close-on-exec in the parent.
                if let Some(fd) = key_fd {
                    if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                // The launcher blocks termination signals to receive them on one thread; the
                // child inherits that mask and must get them back, or SIGTERM would not stop it.
                let mut set: libc::sigset_t = std::mem::zeroed();
                libc::sigemptyset(&mut set);
                for signal in crate::TERMINATION_SIGNALS {
                    libc::sigaddset(&mut set, signal);
                }
                libc::pthread_sigmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut());
                libc::setsid();
                libc::umask(0o077);
                #[cfg(target_os = "linux")]
                {
                    libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                }
                Ok(())
            });
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                return Event::Failed(format!("Could not start the bundled Python: {error}"))
            }
        };
        // Close the parent copy of the child's socket so a disconnect is observable.
        drop(command);
        if let Some(((reader, mut writer), key)) = key_channel.zip(launch.api_key.as_deref()) {
            drop(reader);
            let result = writer
                .set_write_timeout(Some(STARTUP_TIMEOUT))
                .and_then(|()| writer.write_all(key.as_bytes()))
                // Ends the child's read even if a process spawned at the same moment inherited a copy.
                .and_then(|()| writer.shutdown(std::net::Shutdown::Write));
            if let Err(error) = result {
                let _ = child.kill();
                let _ = child.wait();
                return Event::Failed(format!("Cannot deliver the session credential: {error}"));
            }
        }
        let pid = child.id() as i32;
        let _ =
            crate::settings::write_private(&self.paths.pid_file(), format!("{pid}\n").as_bytes());
        self.log.line(&format!(
            "--- harness started (pid {pid}) in {}",
            launch.workspace.display()
        ));

        // Direct API keys need not have an identifiable prefix. Remove the actual value
        // from both streams before passing them to the shared log and crash page.
        let key = launch.api_key;
        let stdout_key = key.clone();
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let log = Arc::clone(&self.log);
        let ready_prefix = contract.ready_prefix.clone();
        let bind_host = contract.bind_host.clone();
        std::thread::spawn(move || {
            let mut ready = false;
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                log_output(&log, &line, stdout_key.as_deref());
                if !ready {
                    if let Some(url) = open_address(&line, &ready_prefix, &bind_host) {
                        ready = true;
                        let _ = readiness.send(Message::Ready(url));
                    }
                }
            }
        });
        let log = Arc::clone(&self.log);
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log_output(&log, &line, key.as_deref());
            }
        });

        let start = Instant::now();
        let mut ready = false;
        let mut stopping = None;
        let (status, startup_timeout) = loop {
            let message = inbox.recv_timeout(Duration::from_millis(100));
            match child.try_wait() {
                Ok(Some(status)) => break (Some(status), false),
                Ok(None) => {}
                Err(error) => {
                    self.log
                        .line(&format!("--- could not check the harness: {error}"));
                    unsafe { libc::kill(-pid, libc::SIGKILL) };
                    break (child.wait().ok(), false);
                }
            }
            match message {
                Ok(Message::Ready(url)) if stopping.is_none() => {
                    ready = true;
                    notify(Event::Ready(url));
                }
                Ok(Message::Stop) if stopping.is_none() => {
                    stopping = Some(Instant::now());
                    unsafe { libc::kill(pid, libc::SIGTERM) };
                }
                _ => {}
            }
            let startup_timeout =
                !ready && stopping.is_none() && start.elapsed() >= STARTUP_TIMEOUT;
            let stop_timeout = stopping.is_some_and(|time| time.elapsed() >= STOP_TIMEOUT);
            if startup_timeout || stop_timeout {
                if stop_timeout {
                    self.log
                        .line("--- harness did not stop in time; forcing it");
                }
                unsafe { libc::kill(-pid, libc::SIGKILL) };
                break (child.wait().ok(), startup_timeout);
            }
        };

        let _ = std::fs::remove_file(self.paths.pid_file());
        let code = status.and_then(|status| status.code());
        self.log.line(&format!(
            "--- harness exited ({})",
            code.map_or("signal".into(), |code| format!("code {code}"))
        ));
        if stopping.is_some() {
            Event::Stopped
        } else if startup_timeout {
            Event::Failed("The harness did not start within 60 seconds.".into())
        } else if ready {
            Event::Exited { code }
        } else {
            Event::Failed("The harness stopped while starting.".into())
        }
    }
}

fn log_output(log: &Log, line: &str, key: Option<&str>) {
    match key {
        Some(secret) => log.line(&line.replace(secret, "[redacted]")),
        None => log.line(line),
    }
}

/// The authenticated address from the `│ Open: http://127.0.0.1:PORT/?token=…` line.
fn open_address(line: &str, ready_prefix: &str, bind_host: &str) -> Option<Url> {
    let at = line.find(ready_prefix)?;
    let http_at = ready_prefix.find("http://")?;
    let url = Url::parse(line[at + http_at..].trim()).ok()?;
    (url.host_str() == Some(bind_host)).then_some(url)
}

/// Stop a harness left behind by a previous launch, but only if the PID still belongs to our
/// bundled interpreter running mathagent (a PID can be reused after a reboot).
fn stop_orphan(paths: &Paths, log: &Log) {
    let Ok(text) = std::fs::read_to_string(paths.pid_file()) else {
        return;
    };
    let _ = std::fs::remove_file(paths.pid_file());
    let Ok(pid) = text.trim().parse::<i32>() else {
        return;
    };
    if pid <= 1 || unsafe { libc::kill(pid, 0) } != 0 {
        return;
    }
    if !is_our_orphan(pid, &paths.interpreter()) {
        return;
    }
    log.line(&format!(
        "--- stopping a harness left running by a previous launch (pid {pid})"
    ));
    unsafe { libc::kill(pid, libc::SIGTERM) };
    let started = Instant::now();
    while started.elapsed() < STOP_TIMEOUT {
        if !is_our_orphan(pid, &paths.interpreter()) {
            return;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    unsafe { libc::kill(-pid, libc::SIGKILL) };
    std::thread::sleep(Duration::from_millis(500));
}

fn is_our_orphan(pid: i32, interpreter: &Path) -> bool {
    if unsafe { libc::getpgid(pid) } != pid {
        return false;
    }
    let output = Command::new("ps")
        .args([
            "-ww",
            "-o",
            "ppid=",
            "-o",
            "command=",
            "-p",
            &pid.to_string(),
        ])
        .output();
    let Ok(output) = output else { return false };
    let command = String::from_utf8_lossy(&output.stdout);
    let Some((parent, command)) = command.trim_start().split_once(char::is_whitespace) else {
        return false;
    };
    parent == "1"
        && command
            .trim_start()
            .strip_prefix(&*interpreter.to_string_lossy())
            .is_some_and(|args| {
                args.starts_with(" -I -B -u -m square_desktop --gui ")
                    || args.starts_with(" -I -B -u -m mathagent --gui ") // previous releases
            })
}
