//! The PATH a terminal would have. Apps opened from the Finder or a desktop launcher get a
//! minimal PATH, so Docker and TeX would not be found. The user's login shell is asked once, with
//! a timeout, because an interactive shell profile can wait for input forever.
use std::io::{ErrorKind, Read};
use std::os::fd::AsRawFd;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(3);
const START: &str = "__SQUARE_HARNESS_PATH__";
const END: &str = "__SQUARE_HARNESS_END__";

pub fn resolve() -> String {
    let current = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".into());
    let mut parts: Vec<String> = match login_shell_path() {
        Some(path) => path.split(':').map(String::from).collect(),
        None => current.split(':').map(String::from).collect(),
    };
    let home = crate::settings::home();
    let fallbacks = [
        "/opt/homebrew/bin".to_string(),
        "/usr/local/bin".to_string(),
        home.join(".docker/bin").to_string_lossy().into_owned(),
        "/Library/TeX/texbin".to_string(),
        "/usr/bin".to_string(),
        "/bin".to_string(),
    ];
    for dir in fallbacks {
        if !parts.contains(&dir) && std::path::Path::new(&dir).is_dir() {
            parts.push(dir);
        }
    }
    parts.retain(|p| !p.is_empty());
    parts.join(":")
}

fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/'))?;
    let mut child = Command::new(shell)
        .args(["-ilc", &format!("printf '{START}%s{END}' \"$PATH\"")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < TIMEOUT => {
                std::thread::sleep(Duration::from_millis(25))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                eprintln!(
                    "Login shell did not report PATH within {TIMEOUT:?}; using the current PATH."
                );
                return None;
            }
        }
    }
    // A shell profile can leave a background program holding the pipe open
    // after the shell exits. Only read the bytes already available.
    let mut stdout = child.stdout.take()?;
    let fd = stdout.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return None;
    }
    let mut output = String::new();
    if let Err(error) = stdout.read_to_string(&mut output) {
        if error.kind() != ErrorKind::WouldBlock {
            return None;
        }
    }
    let start = output.rfind(START)? + START.len();
    let end = output[start..].find(END)? + start;
    let path = output[start..end].trim();
    (!path.is_empty()).then(|| path.to_string())
}
