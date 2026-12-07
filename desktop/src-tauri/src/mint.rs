//! Runs desktop/helper/mint.py with the bundled Python to create the scoped DeepInfra token.
//! The account key goes to the helper on stdin only, never in argv, the environment or a log.
//! The helper inherits the harness's environment rules (PATH, scrubbed variables, CA file), so
//! the minting call trusts the same certificates as the harness will.
use crate::settings::Paths;
use serde::Deserialize;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Deserialize)]
pub struct Minted {
    pub model: String,
    pub expires_at: u64,
}

#[derive(Deserialize)]
struct Reply {
    ok: bool,
    model: Option<String>,
    expires_at: Option<u64>,
    error: Option<String>,
}

pub fn mint(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    key: String,
    key_name: &str,
    limit: f64,
    days: u32,
) -> Result<Minted, String> {
    let helper = paths.helper.join("mint.py");
    if !helper.is_file() || !paths.interpreter().is_file() {
        return Err("The bundled Python or its minting helper is missing. In a development checkout, run cargo xtask python <target> from desktop/.".into());
    }
    let mut command = Command::new(paths.interpreter());
    command
        .args(["-I", "-B"])
        .arg(&helper)
        .arg(&paths.data)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in crate::harness::SCRUBBED {
        command.env_remove(name);
    }
    command.env("PATH", path_env);
    if let Some(file) = ssl_cert_file {
        command.env("SSL_CERT_FILE", file);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start the minting helper: {e}"))?;
    let request =
        serde_json::json!({ "key": key, "key_name": key_name, "limit": limit, "days": days })
            .to_string();
    drop(key);
    {
        let mut stdin = child.stdin.take().expect("piped stdin");
        stdin
            .write_all(request.as_bytes())
            .map_err(|e| format!("Could not talk to the minting helper: {e}"))?;
    }
    drop(request);
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < TIMEOUT => {
                std::thread::sleep(Duration::from_millis(100))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(
                    "DeepInfra did not answer in time. Check your network and try again.".into(),
                );
            }
        }
    };
    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some(mut out) = child.stdout.take() {
        let _ = out.read_to_string(&mut stdout);
    }
    if let Some(mut err) = child.stderr.take() {
        let _ = err.read_to_string(&mut stderr);
    }
    let reply: Reply = serde_json::from_str(stdout.trim()).map_err(|_| {
        let detail = stderr.lines().last().unwrap_or("no output");
        format!("The minting helper failed ({status}): {detail}")
    })?;
    match reply {
        Reply {
            ok: true,
            model: Some(model),
            expires_at: Some(expires_at),
            ..
        } => Ok(Minted { model, expires_at }),
        Reply { error, .. } => Err(error.unwrap_or_else(|| "Minting failed.".into())),
    }
}
