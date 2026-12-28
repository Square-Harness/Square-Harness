//! Runs the credential helpers with the bundled Python: desktop/helper/mint.py creates the scoped
//! DeepInfra token, desktop/helper/openrouter.py checks and saves an OpenRouter key. Keys go to
//! the helpers on stdin only, never in argv, the environment or a log.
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

/// Run a helper script with the bundled Python, sending `request` (which may hold a key) on stdin.
/// Returns the helper's JSON reply.
fn run_helper(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    script: &str,
    provider: &str,
    request: String,
) -> Result<serde_json::Value, String> {
    let helper = paths.helper.join(script);
    if !helper.is_file() || !paths.interpreter().is_file() {
        return Err(format!("The bundled Python or its helper {script} is missing. In a development checkout, run desktop/build-backend.sh."));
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
    let mut child = command.spawn().map_err(|e| format!("Could not start the helper {script}: {e}"))?;
    {
        let mut stdin = child.stdin.take().expect("piped stdin");
        stdin.write_all(request.as_bytes()).map_err(|e| format!("Could not talk to the helper {script}: {e}"))?;
    }
    drop(request);
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < TIMEOUT => std::thread::sleep(Duration::from_millis(100)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{provider} did not answer in time. Check your network and try again."));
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
    serde_json::from_str(stdout.trim()).map_err(|_| {
        let detail = stderr.lines().last().unwrap_or("no output");
        format!("The helper {script} failed ({status}): {detail}")
    })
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
    let request = serde_json::json!({ "key": key, "key_name": key_name, "limit": limit, "days": days }).to_string();
    drop(key);
    let reply: Reply = serde_json::from_value(run_helper(paths, path_env, ssl_cert_file, "mint.py", "DeepInfra", request)?)
        .map_err(|_| "The minting helper sent an unexpected reply.".to_string())?;
    match reply {
        Reply { ok: true, model: Some(model), expires_at: Some(expires_at), .. } => Ok(Minted { model, expires_at }),
        Reply { error, .. } => Err(error.unwrap_or_else(|| "Minting failed.".into())),
    }
}

/// What helper/openrouter.py decided about a pasted OpenRouter key.
pub enum OpenRouterKey {
    /// Saved; its expiry (None: never).
    Saved { expires_at: Option<u64> },
    /// Not saved: the key has no credit limit or no expiry; save only if the user confirms.
    NeedsConfirmation(Vec<String>),
}

#[derive(Deserialize)]
struct OpenRouterReply {
    ok: bool,
    expires_at: Option<u64>,
    #[serde(default)]
    warnings: Vec<String>,
    error: Option<String>,
}

/// Check the OpenRouter key with OpenRouter and save it (see helper/openrouter.py).
pub fn save_openrouter(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    key: String,
    confirm: bool,
) -> Result<OpenRouterKey, String> {
    let request = serde_json::json!({ "key": key, "confirm": confirm }).to_string();
    drop(key);
    let reply: OpenRouterReply =
        serde_json::from_value(run_helper(paths, path_env, ssl_cert_file, "openrouter.py", "OpenRouter", request)?)
            .map_err(|_| "The OpenRouter helper sent an unexpected reply.".to_string())?;
    match reply {
        OpenRouterReply { ok: true, expires_at, .. } => Ok(OpenRouterKey::Saved { expires_at }),
        OpenRouterReply { error: Some(error), .. } => Err(error),
        OpenRouterReply { warnings, .. } if !warnings.is_empty() => Ok(OpenRouterKey::NeedsConfirmation(warnings)),
        _ => Err("Saving the OpenRouter key failed.".into()),
    }
}
