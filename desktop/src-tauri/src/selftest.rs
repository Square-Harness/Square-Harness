// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Packaged offline `--self-test` entry point, run before normal GUI window startup.
//!
//! Creates a disposable profile and workspace, starts the actual bundled harness with a fake
//! OpenRouter key, captures its readiness URL privately, checks unauthenticated rejection (401)
//! plus authenticated `/api/status` and `/api/settings`, verifies log redaction, stops the child
//! cleanly, and checks that no runtime credential file was created.
use crate::contract::LaunchContract;
use crate::harness::{Event, Harness, Launch};
use crate::settings::{private_dir, Paths, Provider};
use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, OnceLock};
use std::time::Duration;
use tempfile::TempDir;
use url::Url;

const FAKE_KEY: &str = "sk-or-v1-selftest00000000000000000000000000000000";
const READY_TIMEOUT: Duration = Duration::from_secs(45);

fn locate_python_bundle() -> Result<PathBuf, String> {
    if let Some(dir) = std::env::var_os("SQUARE_SELF_TEST_RESOURCES") {
        let candidate = PathBuf::from(dir).join("python");
        if candidate.join("bin/python3.12").is_file() {
            return Ok(candidate);
        }
    }
    let exe = std::env::current_exe()
        .map_err(|e| format!("Cannot resolve launcher executable path: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "Launcher executable has no parent directory.".to_string())?;
    let mut candidates = vec![
        // Installed Linux .deb / AppImage
        exe_dir.join("../lib/Square Harness/python"),
        // Installed macOS .app bundle
        exe_dir.join("../Resources/python"),
        // Adjacent resource dir
        exe_dir.join("resources/python"),
        exe_dir.join("python"),
    ];
    // Development builds under desktop/target/<profile>/ or desktop/target/<triple>/<profile>/
    for ancestor in exe_dir.ancestors().take(5) {
        candidates.push(ancestor.join("src-tauri/resources/python"));
    }
    for candidate in candidates {
        if candidate.join("bin/python3.12").is_file() {
            return Ok(fs::canonicalize(&candidate).unwrap_or(candidate));
        }
    }
    Err(format!(
        "Could not locate bundled python/ relative to {}. Run cargo xtask python <target> from desktop/ first.",
        exe.display()
    ))
}

fn http_get(
    host: &str,
    port: u16,
    path: &str,
    bearer: Option<&str>,
) -> Result<(u16, String), String> {
    let mut stream = TcpStream::connect((host, port))
        .map_err(|e| format!("Cannot connect to {host}:{port}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let mut req = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(token) = bearer {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("Failed to write request for {path}: {e}"))?;
    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("Failed to read response for {path}: {e}"))?;
    let text = String::from_utf8_lossy(&raw);
    let (head, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| format!("Malformed HTTP response for {path}"))?;
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("Missing HTTP status code for {path}"))?;
    Ok((status, body.to_string()))
}

fn extract_token(url: &Url) -> Option<String> {
    url.query_pairs()
        .find_map(|(k, v)| (k == "token").then(|| v.into_owned()))
        .filter(|t| !t.is_empty())
}

fn run_against(python: PathBuf) -> Result<(), String> {
    let scratch = TempDir::new().map_err(|e| format!("Cannot create scratch directory: {e}"))?;
    let scratch_path = scratch.path().to_path_buf();
    let data = scratch_path.join("profile");
    let workspace = scratch_path.join("workspace");
    private_dir(&data).map_err(|e| format!("Cannot create private profile dir: {e}"))?;
    fs::create_dir_all(&workspace).map_err(|e| format!("Cannot create workspace dir: {e}"))?;

    let paths = Paths { data, python };
    let contract = LaunchContract::load(&paths.launch_contract())?;
    let harness = Arc::new(Harness::new(paths.clone()));

    let (tx, rx) = mpsc::channel::<Event>();
    let path_env = Arc::new(OnceLock::new());
    let _ = path_env.set(std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()));
    let ssl_cert_file = paths.certifi().is_file().then(|| paths.certifi());

    let running = harness
        .start(
            Launch {
                commands: None,
                workspace: workspace.clone(),
                path_env,
                ssl_cert_file,
                provider: Provider::OpenRouter,
                catalog: None,
                api_key: Some(FAKE_KEY.into()),
                port: Some(0),
                tex_bin: None,
            },
            move |event| {
                let _ = tx.send(event);
            },
        )
        .map_err(|e| format!("Cannot start harness supervisor: {e}"))?;

    let ready_url = match rx.recv_timeout(READY_TIMEOUT) {
        Ok(Event::Ready(url)) => url,
        Ok(Event::Failed(msg)) => {
            running.wait();
            return Err(format!("Harness failed to start: {msg}"));
        }
        Ok(Event::Exited { code }) => {
            running.wait();
            return Err(format!("Harness exited before ready (code {code:?})"));
        }
        Ok(Event::Stopped) => {
            running.wait();
            return Err("Harness stopped unexpectedly before ready".into());
        }
        Err(_) => {
            running.request_stop();
            running.wait();
            return Err("Timed out waiting for bundled harness readiness".into());
        }
    };

    let check_result = verify_live_endpoints(&ready_url, &contract.bind_host, &workspace, &paths);

    // Always stop the child and wait for full supervisor cleanup, even if a probe failed.
    running.request_stop();
    let stop_event = rx.recv_timeout(Duration::from_secs(30));
    running.wait();

    check_result?;

    match stop_event {
        Ok(Event::Stopped) => {}
        other => {
            return Err(format!(
                "Expected clean Event::Stopped on shutdown, got {:?}",
                other.map(|e| match e {
                    Event::Ready(_) => "Ready",
                    Event::Exited { .. } => "Exited",
                    Event::Failed(_) => "Failed",
                    Event::Stopped => "Stopped",
                })
            ));
        }
    }

    if paths.pid_file().exists() {
        return Err("PID file still exists after shutdown.".into());
    }
    if let Ok(entries) = fs::read_dir(paths.runtime_dir()) {
        if entries.flatten().next().is_some() {
            return Err("Runtime key file was not removed after shutdown.".into());
        }
    }

    drop(scratch);
    if scratch_path.exists() {
        return Err("Scratch directory was not removed after self-test.".into());
    }
    Ok(())
}

fn verify_live_endpoints(
    url: &Url,
    bind_host: &str,
    workspace: &Path,
    paths: &Paths,
) -> Result<(), String> {
    if paths.runtime_dir().exists() {
        return Err("Unexpected runtime files during the OpenRouter session.".into());
    }
    let port = url
        .port_or_known_default()
        .ok_or_else(|| "Ready URL has no port".to_string())?;
    let token = extract_token(url).ok_or_else(|| "Ready URL is missing ?token=".to_string())?;

    // Unauthenticated request must be rejected.
    let (unauth_code, _) = http_get(bind_host, port, "/api/status", None)?;
    if unauth_code != 401 {
        return Err(format!(
            "Expected 401 for unauthenticated /api/status, got {unauth_code}"
        ));
    }

    // Authenticated /api/status must report OpenRouter profile, models, and disposable workspace.
    let (status_code, status_body) = http_get(bind_host, port, "/api/status", Some(&token))?;
    if status_code != 200 {
        return Err(format!("Expected 200 for /api/status, got {status_code}"));
    }
    let status: Value =
        serde_json::from_str(&status_body).map_err(|e| format!("Invalid /api/status JSON: {e}"))?;
    let profile = status["defaults"]["api_profile"].as_str().unwrap_or("");
    if profile != "openrouter" {
        return Err(format!(
            "Expected defaults.api_profile == \"openrouter\", got {profile:?}"
        ));
    }
    if status["allow_python"].as_bool() != Some(false) {
        return Err("Personal Python Lab must not enable unsandboxed Python.".into());
    }
    let (code, body) = http_get(bind_host, port, "/api/feedback/config", Some(&token))?;
    let feedback: Value =
        serde_json::from_str(&body).map_err(|e| format!("Invalid feedback config: {e}"))?;
    if code != 200 || feedback["desktop"] != true || feedback["delivery_mode"] != "saved" {
        return Err("Desktop feedback must default to local storage.".into());
    }
    let choices = status["model_choices"]
        .as_array()
        .map(|a| a.len())
        .unwrap_or(0);
    if choices == 0 {
        return Err("Expected non-empty model_choices for openrouter profile.".into());
    }
    let reported_ws = status["workspace"].as_str().unwrap_or("");
    let canonical_ws = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    if reported_ws != canonical_ws.to_string_lossy() {
        return Err(format!(
            "Workspace mismatch: expected {}, got {reported_ws}",
            canonical_ws.display()
        ));
    }

    // Authenticated /api/settings must succeed.
    let (settings_code, settings_body) = http_get(bind_host, port, "/api/settings", Some(&token))?;
    if settings_code != 200 {
        return Err(format!(
            "Expected 200 for /api/settings, got {settings_code}"
        ));
    }
    let settings: Value = serde_json::from_str(&settings_body)
        .map_err(|e| format!("Invalid /api/settings JSON: {e}"))?;
    if !settings.is_object() {
        return Err("Expected JSON object from /api/settings.".into());
    }

    lab_through_harness(bind_host, port, &token)?;

    // Private log must exist with mode 0600 and redact both the pairing token and fake key.
    let log_meta =
        fs::metadata(paths.log_file()).map_err(|e| format!("Missing harness log: {e}"))?;
    if (log_meta.permissions().mode() & 0o077) != 0 {
        return Err("Harness log is not private (mode 0600).".into());
    }
    let log_text = fs::read_to_string(paths.log_file())
        .map_err(|e| format!("Cannot read harness log: {e}"))?;
    if log_text.contains(&token) || log_text.contains(FAKE_KEY) {
        return Err("Harness log leaked an unredacted token or API key.".into());
    }
    Ok(())
}

/// `SQUARE_SELF_TEST_LAB=optional` accepts a computer that cannot confine Python Lab (it is then
/// reported, not failed): for kernels without Landlock.
fn lab_optional() -> bool {
    std::env::var("SQUARE_SELF_TEST_LAB").as_deref() == Ok("optional")
}

/// The harness must report Python Lab on the local sandbox and available (its own probe and a
/// confined Matplotlib run have passed).
fn lab_through_harness(host: &str, port: u16, token: &str) -> Result<(), String> {
    let until = std::time::Instant::now() + Duration::from_secs(90);
    loop {
        let (code, body) = http_get(host, port, "/api/status", Some(token))?;
        if code != 200 {
            return Err(format!("Expected 200 for /api/status, got {code}"));
        }
        let status: Value =
            serde_json::from_str(&body).map_err(|e| format!("Invalid /api/status JSON: {e}"))?;
        let lab = &status["python_lab"];
        if lab["backend"] != "local" {
            return Err(format!(
                "Python Lab does not use the desktop sandbox: {lab}"
            ));
        }
        match lab["state"].as_str() {
            Some("available") => return Ok(()),
            Some("unavailable") if lab_optional() => {
                println!(
                    "Python Lab is unavailable on this computer: {}",
                    lab["reason"]
                );
                return Ok(());
            }
            Some("unavailable") => {
                return Err(format!("Python Lab is unavailable: {}", lab["reason"]))
            }
            _ if std::time::Instant::now() > until => {
                return Err("Python Lab was still being checked after 90 s".into())
            }
            _ => std::thread::sleep(Duration::from_millis(250)),
        }
    }
}

/// The installed helper confines the bundled Python: the numerical libraries load, a plot is
/// saved in the scratch folder, and a file outside it cannot be read.
fn lab_directly(python: &Path, helper: &Path) -> Result<String, String> {
    if !helper.is_file() {
        return Err(format!(
            "The Python Lab sandbox helper is missing ({})",
            helper.display()
        ));
    }
    let scratch = TempDir::new().map_err(|e| format!("Cannot create scratch directory: {e}"))?;
    fs::set_permissions(scratch.path(), fs::Permissions::from_mode(0o700))
        .map_err(|e| e.to_string())?;
    let probe = std::process::Command::new(helper)
        .args(["probe", "--scratch"])
        .arg(scratch.path())
        .output()
        .map_err(|e| format!("Cannot run the sandbox helper: {e}"))?;
    let report = String::from_utf8_lossy(&probe.stdout).trim().to_string();
    if !probe.status.success() {
        if lab_optional() {
            return Ok(format!("Python Lab unavailable here: {report}"));
        }
        return Err(format!("The sandbox probe failed: {report}"));
    }
    let outside = TempDir::new().map_err(|e| format!("Cannot create a folder: {e}"))?;
    fs::write(outside.path().join("secret.txt"), "private").map_err(|e| e.to_string())?;
    let code = "import sys, numpy, scipy, sympy, mpmath, matplotlib\n\
                matplotlib.use('Agg')\n\
                import matplotlib.pyplot as plt\n\
                plt.plot([0, 1], [1, 0]); plt.savefig('plot.png')\n\
                try:\n    open(sys.argv[1]).read(); print('ESCAPED')\n\
                except OSError:\n    print('confined', numpy.__version__, scipy.__version__)";
    let bundle = python.parent().and_then(Path::parent).unwrap_or(python);
    let run = std::process::Command::new(helper)
        .args(["run", "--scratch"])
        .arg(scratch.path())
        .arg("--read")
        .arg(bundle)
        .args(["--memory-mb", "2048", "--wall-seconds", "120", "--"])
        .arg(python)
        .args(["-I", "-B", "-c", code])
        .arg(outside.path().join("secret.txt"))
        .output()
        .map_err(|e| format!("Cannot run the sandbox helper: {e}"))?;
    let text = String::from_utf8_lossy(&run.stdout).trim().to_string();
    if !run.status.success()
        || !text.starts_with("confined")
        || !scratch.path().join("plot.png").is_file()
    {
        return Err(format!(
            "The sandboxed Python check failed ({}): {text} {}",
            run.status,
            String::from_utf8_lossy(&run.stderr).trim()
        ));
    }
    Ok(format!("{} ({report})", text))
}

pub fn run() -> i32 {
    let python = match locate_python_bundle() {
        Ok(python) => python,
        Err(error) => {
            eprintln!("Square Harness desktop self-test failed: {error}");
            return 1;
        }
    };
    let helper = Paths {
        data: PathBuf::new(),
        python: python.clone(),
    }
    .sandbox_helper();
    match lab_directly(&python.join("bin/python3.12"), &helper) {
        Ok(summary) => println!("Python Lab sandbox: {summary}"),
        Err(error) => {
            eprintln!("Square Harness desktop self-test failed: {error}");
            return 1;
        }
    }
    match run_against(python) {
        Ok(()) => {
            println!("Square Harness desktop self-test passed (openrouter contract, status, settings, Python Lab sandbox, redaction, shutdown, cleanup).");
            0
        }
        Err(error) => {
            eprintln!("Square Harness desktop self-test failed: {error}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_failure_cleans_up_scratch_and_runtime_key() {
        let scratch = TempDir::new().unwrap();
        let data = scratch.path().join("profile");
        let workspace = scratch.path().join("workspace");
        private_dir(&data).unwrap();
        let paths = Paths {
            data,
            python: scratch.path().join("missing-python"),
        };
        let harness = Arc::new(Harness::new(paths.clone()));
        let (tx, rx) = mpsc::channel();
        let path_env = Arc::new(OnceLock::new());
        let _ = path_env.set("/usr/bin:/bin".into());
        let running = harness
            .start(
                Launch {
                    commands: None,
                    workspace,
                    path_env,
                    ssl_cert_file: None,
                    provider: Provider::OpenRouter,
                    catalog: None,
                    api_key: Some(FAKE_KEY.into()),
                    port: Some(0),
                    tex_bin: None,
                },
                move |e| {
                    let _ = tx.send(e);
                },
            )
            .unwrap();
        let event = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        running.wait();
        assert!(matches!(event, Event::Failed(_)));
        assert!(!paths.pid_file().exists());
        assert!(!paths.runtime_dir().exists());
    }
}
