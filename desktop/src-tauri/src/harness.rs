//! Starts and supervises the bundled harness (`python3.12 -I -B -u -m mathagent --gui`).
//!
//! - Python is spawned from one long-lived supervisor thread. On Linux, PR_SET_PDEATHSIG fires
//!   when the *spawning thread* exits, so that thread waits for the child for its whole life.
//! - stdout and stderr are read for the process's whole life. If they were not, the 64 KB pipe
//!   buffer would fill, Python would block on its next print, and the interface would freeze.
//! - A PID file lets the next launch stop a harness left behind by a crash or force-quit, which
//!   would otherwise keep the port and the workspace lock.
use crate::logfile::Log;
use crate::settings::Paths;
use std::io::{BufRead, BufReader};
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

/// Inherited variables that must not reach the harness (the maintained launcher,
/// scripts/start-deepinfra.py, removes the same ones). Keep the two lists in sync.
pub const SCRUBBED: &[&str] = &[
    "DEEPINFRA_API_KEY",
    "DEEPINFRA_API_KEY_FILE",
    "DEEPINFRA_ALLOW_LOOPBACK",
    "SH_DEEPINFRA_SERVICE_TIER",
    "OPENROUTER_API_KEY",
    "OPENROUTER_API_KEY_FILE",
    "OPENROUTER_ALLOW_LOOPBACK",
    "SQUARE_OPENAI_THINKING_FRACTION",
    "SQUARE_OPENAI_STRUCTURED_THINKING_FRACTION",
    "SQUARE_OPENAI_PROFILE",
];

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
    pub workspace: PathBuf,
    pub path_env: Arc<OnceLock<String>>,
    pub ssl_cert_file: Option<PathBuf>,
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
        if let Err(error) = std::fs::create_dir_all(&launch.workspace) {
            return Event::Failed(format!(
                "Cannot create the workspace folder {}: {error}",
                launch.workspace.display()
            ));
        }
        if matches!(inbox.try_recv(), Ok(Message::Stop)) {
            return Event::Stopped;
        }
        let mut command = Command::new(&interpreter);
        command
            .args([
                "-I",
                "-B",
                "-u",
                "-m",
                "mathagent",
                "--gui",
                "--no-browser",
                "--gui-host",
                "127.0.0.1",
            ])
            .args(["--gui-port", &PREFERRED_PORT.to_string()])
            .arg("--workspace")
            .arg(&launch.workspace)
            .args([
                "--backend",
                "openai",
                "--api-profile",
                "deepinfra",
                "--allow-remote-model",
            ])
            .args(["--assistant-concurrency", "5"])
            .current_dir(&launch.workspace)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for name in SCRUBBED {
            command.env_remove(name);
        }
        command
            .env("PATH", path_env)
            .env("DEEPINFRA_API_KEY_FILE", self.paths.credential())
            .env("SH_DEEPINFRA_SERVICE_TIER", "standard");
        match &launch.ssl_cert_file {
            Some(file) => {
                command.env("SSL_CERT_FILE", file);
            }
            None => {}
        }
        unsafe {
            command.pre_exec(|| {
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
        let pid = child.id() as i32;
        let _ =
            crate::settings::write_private(&self.paths.pid_file(), format!("{pid}\n").as_bytes());
        self.log.line(&format!(
            "--- harness started (pid {pid}) in {}",
            launch.workspace.display()
        ));

        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let log = Arc::clone(&self.log);
        std::thread::spawn(move || {
            let mut ready = false;
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                log.line(&line);
                if !ready {
                    if let Some(url) = open_address(&line) {
                        ready = true;
                        let _ = readiness.send(Message::Ready(url));
                    }
                }
            }
        });
        let log = Arc::clone(&self.log);
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log.line(&line);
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

/// The authenticated address from the `│ Open: http://127.0.0.1:PORT/?token=…` line.
fn open_address(line: &str) -> Option<Url> {
    let start = line.find("Open: http://")? + "Open: ".len();
    let url = Url::parse(line[start..].trim()).ok()?;
    (url.host_str() == Some("127.0.0.1")).then_some(url)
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
            .is_some_and(|args| args.starts_with(" -I -B -u -m mathagent --gui "))
}
