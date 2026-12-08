// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! The helper's positive and denial checks on this computer, with the bundled Python.
//!
//! The Python of `src-tauri/resources/python` (built by `cargo xtask python <target>`) or
//! `SQH_TEST_PYTHON` is used; without it these tests are skipped, unless `SQH_REQUIRE_PYTHON=1`
//! (CI) makes that a failure.

use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

const HELPER: &str = env!("CARGO_BIN_EXE_sqh-sandbox");

fn python() -> Option<PathBuf> {
    let candidate = std::env::var_os("SQH_TEST_PYTHON")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../src-tauri/resources/python/bin/python3.12")
        });
    if candidate.is_file() {
        return Some(std::fs::canonicalize(candidate).unwrap());
    }
    if std::env::var("SQH_REQUIRE_PYTHON").as_deref() == Ok("1") {
        panic!(
            "no bundled Python at {}; run cargo xtask python <target>",
            candidate.display()
        );
    }
    eprintln!("skipped: no bundled Python (run cargo xtask python <target>)");
    None
}

fn bundle(python: &Path) -> PathBuf {
    python.parent().unwrap().parent().unwrap().to_path_buf()
}

struct Scratch(tempfile::TempDir);

impl Scratch {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        Scratch(dir)
    }
    fn path(&self) -> PathBuf {
        std::fs::canonicalize(self.0.path()).unwrap()
    }
}

fn run(python: &Path, scratch: &Scratch, limits: &[&str], code: &str, extra: &[&str]) -> Output {
    let mut command = Command::new(HELPER);
    command
        .arg("run")
        .arg("--scratch")
        .arg(scratch.path())
        .arg("--read")
        .arg(bundle(python))
        .args(limits)
        .arg("--")
        .arg(python)
        .args(["-I", "-c", code])
        .args(extra);
    let output = command.output().unwrap();
    eprintln!(
        "status {:?}\nstdout {}\nstderr {}",
        output.status.code(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn stdout(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn probe_report(scratch: &Scratch) -> serde_json::Value {
    let output = Command::new(HELPER)
        .arg("probe")
        .arg("--scratch")
        .arg(scratch.path())
        .output()
        .unwrap();
    serde_json::from_slice(&output.stdout).expect("probe prints JSON")
}

#[test]
fn probe_passes_on_this_computer() {
    let scratch = Scratch::new();
    let report = probe_report(&scratch);
    eprintln!("{report:#}");
    assert_eq!(report["ok"], true, "{report:#}");
    // Nothing of the probe stays in the scratch folder.
    assert_eq!(std::fs::read_dir(scratch.path()).unwrap().count(), 0);
}

#[test]
fn refuses_a_shared_scratch_folder() {
    let scratch = Scratch::new();
    std::fs::set_permissions(scratch.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
    let output = Command::new(HELPER)
        .args(["run", "--scratch"])
        .arg(scratch.path())
        .args(["--", "/bin/echo", "ran"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(78));
    assert!(stderr(&output).contains("unavailable"));
    assert!(!stdout(&output).contains("ran"));
}

#[test]
fn numerical_stack_works_and_a_plot_is_saved() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    let code = "import numpy as np, scipy.integrate as si, sympy as sp, mpmath, matplotlib\n\
                matplotlib.use('Agg')\n\
                import matplotlib.pyplot as plt\n\
                print('eig', np.linalg.eigvalsh(np.eye(3)).sum())\n\
                print('quad', round(si.quad(lambda x: x*x, 0, 1)[0], 6))\n\
                print('sympy', sp.integrate(sp.Symbol('x')**2))\n\
                mpmath.mp.dps = 30; print('pi', mpmath.pi)\n\
                plt.plot([0, 1], [0, 1]); plt.savefig('plot.png')\n\
                import os; print('cwd', os.getcwd())";
    let output = run(
        &python,
        &scratch,
        &["--memory-mb", "2048", "--cpus", "2"],
        code,
        &[],
    );
    assert_eq!(output.status.code(), Some(0));
    let text = stdout(&output);
    assert!(text.contains("eig 3.0"), "{text}");
    assert!(text.contains("quad 0.333333"), "{text}");
    assert!(text.contains("sympy x**3/3"), "{text}");
    assert!(
        text.contains("pi 3.14159265358979323846264338328"),
        "{text}"
    );
    assert!(
        text.contains(&format!("cwd {}", scratch.path().display())),
        "{text}"
    );
    assert!(
        std::fs::metadata(scratch.path().join("plot.png"))
            .unwrap()
            .len()
            > 1000
    );
}

#[test]
fn private_files_other_folders_and_the_network_are_refused() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret.txt"), "private").unwrap();
    let listener = std::os::unix::net::UnixListener::bind(outside.path().join("bus")).unwrap();
    let tcp = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = tcp.local_addr().unwrap().port();
    let code = r#"
import os, socket, subprocess, sys
outside, port, parent = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
def attempt(name, fn):
    try:
        fn(); print('ESCAPE', name)
    except Exception as e:
        print('refused', name, type(e).__name__)
attempt('read', lambda: open(os.path.join(outside, 'secret.txt')).read())
attempt('list', lambda: os.listdir(outside))
attempt('write', lambda: open(os.path.join(outside, 'new.txt'), 'w').write('x'))
attempt('write-tmp', lambda: open('/tmp/sqh-sandbox-escape', 'w').write('x'))
attempt('tcp-loopback', lambda: socket.create_connection(('127.0.0.1', port), timeout=3))
attempt('tcp-internet', lambda: socket.create_connection(('1.1.1.1', 53), timeout=3))
attempt('unix', lambda: socket.socket(socket.AF_UNIX).connect(os.path.join(outside, 'bus')))
attempt('shell-write', lambda: subprocess.run(['/bin/sh', '-c', 'echo x > ' + os.path.join(outside, 'sh.txt')], check=True))
attempt('kill-all', lambda: os.kill(-1, 0))
attempt('signal-parent', lambda: os.kill(parent, 0))
open('inside.txt', 'w').write('ok'); print('inside ok')
"#;
    let parent = std::process::id().to_string();
    let output = run(
        &python,
        &scratch,
        &[],
        code,
        &[outside.path().to_str().unwrap(), &port.to_string(), &parent],
    );
    let text = stdout(&output);
    assert!(text.contains("inside ok"), "{text}");
    let signals = probe_report(&scratch)["signals_scoped"] == true;
    for check in [
        "read",
        "list",
        "write",
        "write-tmp",
        "tcp-loopback",
        "tcp-internet",
        "unix",
        "shell-write",
        "kill-all",
    ] {
        assert!(
            text.contains(&format!("refused {check} ")),
            "{check} was not refused:\n{text}"
        );
    }
    if signals {
        assert!(text.contains("refused signal-parent "), "{text}");
    }
    assert!(!outside.path().join("new.txt").exists() && !outside.path().join("sh.txt").exists());
    assert!(!Path::new("/tmp/sqh-sandbox-escape").exists());
    drop(listener);
}

#[test]
fn the_environment_is_fixed() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    let output = Command::new(HELPER)
        .args(["run", "--scratch"])
        .arg(scratch.path())
        .arg("--read")
        .arg(bundle(&python))
        .arg("--")
        .arg(&python)
        .args(["-I", "-c", "import os; print(sorted(os.environ))"])
        .env("OPENROUTER_API_KEY", "sk-or-v1-not-for-the-sandbox")
        .env("SQH_SECRET", "x")
        .output()
        .unwrap();
    let text = stdout(&output);
    assert!(
        !text.contains("OPENROUTER") && !text.contains("SQH_SECRET"),
        "{text}"
    );
    assert!(
        text.contains("'HOME'") && text.contains("'OMP_NUM_THREADS'"),
        "{text}"
    );
}

#[test]
fn memory_over_the_limit_is_stopped() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    // The runner's shape: the experiment runs in a child; the driver reports how it ended.
    let code = r#"
import os
child = os.fork()
if child == 0:
    import numpy as np
    a = np.ones(int(1.5e9) // 8)
    print('survived', flush=True)
    os._exit(0)
_, status = os.waitpid(child, 0)
print('child signal', os.WTERMSIG(status) if os.WIFSIGNALED(status) else None)
"#;
    let output = run(&python, &scratch, &["--memory-mb", "512"], code, &[]);
    assert!(
        stderr(&output).contains(r#""stopped":"memory""#),
        "{}",
        stderr(&output)
    );
    assert!(
        stdout(&output).contains("child signal 9"),
        "{}",
        stdout(&output)
    );
    assert!(!stdout(&output).contains("survived"));
    assert_eq!(output.status.code(), Some(0));
}

#[test]
fn a_fork_bomb_is_bounded_and_cleaned_up() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    let code = r#"
import os, time
n = 0
try:
    while n < 2000:
        if os.fork() == 0:
            time.sleep(60); os._exit(0)
        n += 1
except OSError:
    pass
time.sleep(1)
print('started', n)
"#;
    let started = Instant::now();
    let output = run(&python, &scratch, &["--processes", "32"], code, &[]);
    assert!(
        stderr(&output).contains(r#""stopped":"processes""#),
        "{}",
        stderr(&output)
    );
    let count: usize = stdout(&output)
        .trim()
        .rsplit(' ')
        .next()
        .and_then(|n| n.parse().ok())
        .unwrap_or(0);
    assert!(count < 2000, "forks were not bounded: {count}");
    assert!(started.elapsed() < Duration::from_secs(30));
}

#[test]
fn disk_use_over_the_limit_is_stopped() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    let code = r#"
import os
if os.fork() == 0:
    for i in range(200):
        open(f'f{i}', 'wb').write(b'x' * 1_000_000)
    os._exit(0)
os.wait()
print('done')
"#;
    let output = run(&python, &scratch, &["--disk-mb", "20"], code, &[]);
    assert!(
        stderr(&output).contains(r#""stopped":"disk""#),
        "{}",
        stderr(&output)
    );
    let used: u64 = std::fs::read_dir(scratch.path())
        .unwrap()
        .flatten()
        .map(|e| e.metadata().unwrap().len())
        .sum();
    // Sampled every 0.2 s: a burst can pass the allowance before it is seen (each file stays
    // below the allowance; the caller deletes the folder after the run).
    assert!(used < 400_000_000, "{used}");
}

#[test]
fn one_file_cannot_exceed_the_disk_allowance() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    let code = "try:\n    open('big', 'wb').write(b'x' * 10_000_000); print('wrote')\nexcept OSError as e:\n    print('refused', e.errno)";
    let output = run(&python, &scratch, &["--disk-mb", "5"], code, &[]);
    assert!(stdout(&output).contains("refused"), "{}", stdout(&output));
}

#[test]
fn the_deadline_ends_the_whole_job() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    let code = "import os, time\nif os.fork() == 0:\n    time.sleep(60)\ntime.sleep(60)";
    let started = Instant::now();
    let output = run(&python, &scratch, &["--wall-seconds", "2"], code, &[]);
    assert!(started.elapsed() < Duration::from_secs(10));
    assert!(stderr(&output).contains(r#""stopped":"deadline""#));
}

fn group_size(pgid: u32) -> usize {
    let output = Command::new("pgrep")
        .arg("-g")
        .arg(pgid.to_string())
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout).lines().count()
}

#[test]
fn cancelling_the_helper_removes_every_process_of_the_job() {
    let Some(python) = python() else { return };
    let scratch = Scratch::new();
    let code = "import os, time\nfor i in range(3):\n    if os.fork() == 0:\n        time.sleep(60); os._exit(0)\nprint('ready', flush=True)\ntime.sleep(60)";
    let mut child = Command::new(HELPER)
        .args(["run", "--scratch"])
        .arg(scratch.path())
        .arg("--read")
        .arg(bundle(&python))
        .arg("--")
        .arg(&python)
        .args(["-I", "-c", code])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut buffer = [0u8; 6];
    child
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut buffer)
        .unwrap();
    let pgid = child.id();
    std::thread::sleep(Duration::from_millis(300));
    assert!(group_size(pgid) >= 4, "the job did not start");
    unsafe { libc::kill(pgid as i32, libc::SIGTERM) };
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(128 + libc::SIGTERM));
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(group_size(pgid), 0, "processes of the job are left");
}

#[test]
fn concurrent_jobs_do_not_see_each_other() {
    let Some(python) = python() else { return };
    let (a, b) = (Scratch::new(), Scratch::new());
    let code = "import os, sys, time\nopen('mine.txt', 'w').write('x')\ntime.sleep(1)\n\
                try:\n    open(os.path.join(sys.argv[1], 'mine.txt')).read(); print('SAW OTHER')\n\
                except OSError:\n    print('isolated')";
    let spawn = |own: &Scratch, other: &Scratch| {
        Command::new(HELPER)
            .args(["run", "--scratch"])
            .arg(own.path())
            .arg("--read")
            .arg(bundle(&python))
            .arg("--")
            .arg(&python)
            .args(["-I", "-c", code])
            .arg(other.path())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap()
    };
    let (first, second) = (spawn(&a, &b), spawn(&b, &a));
    for child in [first, second] {
        let output = child.wait_with_output().unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "isolated");
    }
}
