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
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use url::Url;

pub const PREFERRED_PORT: u16 = 8790;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(60);
/// `Hub.shutdown(wait=20)` in mathagent/gui/hub.py, plus margin for the server to finish.
pub const STOP_TIMEOUT: Duration = Duration::from_secs(25);

/// Inherited variables that must not reach the harness (the maintained launcher,
/// scripts/start-deepinfra.py, removes the same ones). Keep the two lists in sync.
pub const SCRUBBED: &[&str] = &[
    "DEEPINFRA_API_KEY", "DEEPINFRA_API_KEY_FILE", "DEEPINFRA_ALLOW_LOOPBACK", "SH_DEEPINFRA_SERVICE_TIER",
    "OPENROUTER_API_KEY", "OPENROUTER_API_KEY_FILE", "OPENROUTER_ALLOW_LOOPBACK",
    "SQUARE_OPENAI_THINKING_FRACTION", "SQUARE_OPENAI_STRUCTURED_THINKING_FRACTION", "SQUARE_OPENAI_PROFILE",
];

pub enum Event {
    /// The interface is ready at this authenticated address (contains the session token).
    Ready(Url),
    /// The process ended without being asked to.
    Exited { code: Option<i32> },
    /// It could not be started, or did not become ready in time.
    Failed(String),
}

pub struct Launch {
    pub provider: crate::settings::Provider,
    pub workspace: PathBuf,
    pub path_env: String,
    pub ssl_cert_file: Option<PathBuf>,
}

struct Running {
    pid: i32,
    stopping: Arc<AtomicBool>,
    done: Arc<(Mutex<bool>, Condvar)>,
}

pub struct Harness {
    paths: Paths,
    pub log: Arc<Log>,
    current: Mutex<Option<Running>>,
}

impl Harness {
    pub fn new(paths: Paths) -> Harness {
        let log = Arc::new(Log::new(paths.log_file()));
        Harness { paths, log, current: Mutex::new(None) }
    }

    pub fn is_running(&self) -> bool {
        self.current.lock().unwrap().as_ref().is_some_and(|r| !*r.done.0.lock().unwrap())
    }

    /// Start the harness; `notify` receives events on the supervisor's threads.
    pub fn start(self: &Arc<Self>, launch: Launch, notify: Arc<dyn Fn(Event) + Send + Sync>) {
        self.stop();
        let harness = Arc::clone(self);
        std::thread::Builder::new()
            .name("harness-supervisor".into())
            .spawn(move || harness.supervise(launch, notify))
            .expect("spawn supervisor thread");
    }

    fn supervise(self: Arc<Self>, launch: Launch, notify: Arc<dyn Fn(Event) + Send + Sync>) {
        self.log.clear_tail();
        stop_orphan(&self.paths, &self.log);
        let interpreter = self.paths.interpreter();
        if !interpreter.is_file() {
            notify(Event::Failed(format!(
                "The bundled Python is missing ({}). In a development checkout, run desktop/build-backend.sh.",
                interpreter.display()
            )));
            return;
        }
        if let Err(error) = std::fs::create_dir_all(&launch.workspace) {
            notify(Event::Failed(format!("Cannot create the workspace folder {}: {error}", launch.workspace.display())));
            return;
        }
        let mut command = Command::new(&interpreter);
        command
            .args(["-I", "-B", "-u", "-m", "mathagent", "--gui", "--no-browser", "--gui-host", "127.0.0.1"])
            .args(["--gui-port", &PREFERRED_PORT.to_string()])
            .arg("--workspace")
            .arg(&launch.workspace)
            .args(["--backend", "openai", "--api-profile", launch.provider.profile(), "--allow-remote-model"])
            .args(["--assistant-concurrency", "5"])
            .current_dir(&launch.workspace)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for name in SCRUBBED {
            command.env_remove(name);
        }
        command
            .env("PATH", &launch.path_env)
            .env(launch.provider.key_file_env(), self.paths.credential(launch.provider))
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
                notify(Event::Failed(format!("Could not start the bundled Python: {error}")));
                return;
            }
        };
        let pid = child.id() as i32;
        let _ = crate::settings::write_private(&self.paths.pid_file(), format!("{pid}\n").as_bytes());
        let stopping = Arc::new(AtomicBool::new(false));
        let done = Arc::new((Mutex::new(false), Condvar::new()));
        *self.current.lock().unwrap() = Some(Running { pid, stopping: Arc::clone(&stopping), done: Arc::clone(&done) });
        self.log.line(&format!("--- harness started (pid {pid}) in {}", launch.workspace.display()));

        let ready = Arc::new(AtomicBool::new(false));
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        {
            let (log, ready, notify) = (Arc::clone(&self.log), Arc::clone(&ready), Arc::clone(&notify));
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if !ready.load(Ordering::SeqCst) {
                        if let Some(url) = open_address(&line) {
                            ready.store(true, Ordering::SeqCst);
                            notify(Event::Ready(url));
                        }
                    }
                    log.line(&line);
                }
            });
        }
        {
            let log = Arc::clone(&self.log);
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    log.line(&line);
                }
            });
        }
        {
            let (ready, stopping, done, notify) = (Arc::clone(&ready), Arc::clone(&stopping), Arc::clone(&done), Arc::clone(&notify));
            std::thread::spawn(move || {
                let started = Instant::now();
                while started.elapsed() < STARTUP_TIMEOUT {
                    if ready.load(Ordering::SeqCst) || *done.0.lock().unwrap() {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                if !ready.load(Ordering::SeqCst) && !*done.0.lock().unwrap() {
                    stopping.store(true, Ordering::SeqCst);
                    unsafe { libc::kill(-pid, libc::SIGKILL) };
                    notify(Event::Failed("The harness did not start within 60 seconds.".into()));
                }
            });
        }

        let status = child.wait();
        let _ = std::fs::remove_file(self.paths.pid_file());
        {
            let (flag, signal) = &*done;
            *flag.lock().unwrap() = true;
            signal.notify_all();
        }
        let code = status.ok().and_then(|s| s.code());
        self.log.line(&format!("--- harness exited ({})", code.map_or("signal".into(), |c| format!("code {c}"))));
        if !stopping.load(Ordering::SeqCst) {
            if ready.load(Ordering::SeqCst) {
                notify(Event::Exited { code });
            } else {
                notify(Event::Failed("The harness stopped while starting.".into()));
            }
        }
    }

    /// Ask the harness to pause its work and stop; force it after STOP_TIMEOUT. Blocks.
    pub fn stop(&self) {
        let running = self.current.lock().unwrap().take();
        let Some(running) = running else { return };
        if *running.done.0.lock().unwrap() {
            return;
        }
        running.stopping.store(true, Ordering::SeqCst);
        unsafe { libc::kill(running.pid, libc::SIGTERM) };
        let (flag, signal) = &*running.done;
        let guard = flag.lock().unwrap();
        let (guard, timeout) = signal.wait_timeout_while(guard, STOP_TIMEOUT, |done| !*done).unwrap();
        drop(guard);
        if timeout.timed_out() {
            self.log.line("--- harness did not stop in time; forcing it");
            unsafe { libc::kill(-running.pid, libc::SIGKILL) };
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
    let Ok(text) = std::fs::read_to_string(paths.pid_file()) else { return };
    let _ = std::fs::remove_file(paths.pid_file());
    let Ok(pid) = text.trim().parse::<i32>() else { return };
    if pid <= 1 || unsafe { libc::kill(pid, 0) } != 0 {
        return;
    }
    if !is_our_harness(pid, &paths.interpreter()) {
        return;
    }
    log.line(&format!("--- stopping a harness left running by a previous launch (pid {pid})"));
    unsafe { libc::kill(pid, libc::SIGTERM) };
    let started = Instant::now();
    while started.elapsed() < STOP_TIMEOUT {
        if unsafe { libc::kill(pid, 0) } != 0 {
            return;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    unsafe { libc::kill(-pid, libc::SIGKILL) };
    std::thread::sleep(Duration::from_millis(500));
}

fn is_our_harness(pid: i32, interpreter: &Path) -> bool {
    let output = Command::new("ps").args(["-ww", "-o", "command=", "-p", &pid.to_string()]).output();
    let Ok(output) = output else { return false };
    let command = String::from_utf8_lossy(&output.stdout);
    command.contains(&*interpreter.to_string_lossy()) && command.contains("-m mathagent")
}
