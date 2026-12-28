// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Shared desktop launch contract (`mathagent/desktop_launch.json`).
//!
//! The installed Python package ships `desktop_launch.json`, which defines the loopback bind,
//! readiness prefix, provider arguments, key-file variables, scrubbed environment
//! variables and desktop-only feature switches.
use crate::settings::{AccountInfo, Paths, Provider};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const HELPER_TIMEOUT: Duration = Duration::from_secs(45);
/// A model test sends up to seven requests. Each has its own limit in `square_compatible.py`
/// (MODEL_TIMEOUT), and the user can cancel, so this only ends a helper that stopped working.
const TEST_TIMEOUT: Duration = Duration::from_secs(7 * 600 + 60);

pub const SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct LaunchContract {
    pub schema_version: u32,
    pub bind_host: String,
    pub ready_prefix: String,
    pub harness_arguments: Vec<String>,
    pub key_file_env: String,
    pub mistral_arguments: Vec<String>,
    pub mistral_key_file_env: String,
    pub compatible_arguments: Vec<String>,
    pub compatible_key_file_env: String,
    pub credential_environment: Vec<String>,
    pub hosted_environment: Vec<String>,
    pub desktop_environment: BTreeMap<String, String>,
}

impl LaunchContract {
    pub fn load(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path).map_err(|error| {
            format!(
                "Cannot read the desktop launch contract ({}): {error}. In a development checkout, run cargo xtask python <target> from desktop/.",
                path.display()
            )
        })?;
        Self::parse(&raw)
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        let contract: Self = serde_json::from_str(raw)
            .map_err(|error| format!("Invalid desktop_launch.json: {error}"))?;
        if contract.schema_version != SCHEMA_VERSION {
            return Err(format!(
                "Unsupported desktop_launch.json schema version {} (expected {SCHEMA_VERSION}).",
                contract.schema_version
            ));
        }
        if contract.bind_host.trim().is_empty() || contract.ready_prefix.trim().is_empty() {
            return Err("desktop_launch.json must define bind_host and ready_prefix.".into());
        }
        for provider in [
            Provider::OpenRouter,
            Provider::Mistral,
            Provider::Compatible,
        ] {
            let (args, env) = contract.profile(provider);
            let name = provider.id();
            let expected = if provider == Provider::Compatible {
                "SQUARE_COMPATIBLE_KEY_FILE".to_owned()
            } else {
                format!("{}_API_KEY_FILE", name.to_ascii_uppercase())
            };
            if args.iter().any(String::is_empty)
                || !args.windows(2).any(|pair| pair == ["--api-profile", name])
                || env != expected
                || !contract.credential_environment.iter().any(|key| key == env)
            {
                return Err(format!("Invalid {name} profile in desktop_launch.json."));
            }
        }
        Ok(contract)
    }

    pub fn profile(&self, provider: Provider) -> (&[String], &str) {
        match provider {
            Provider::OpenRouter => (&self.harness_arguments, &self.key_file_env),
            Provider::Mistral => (&self.mistral_arguments, &self.mistral_key_file_env),
            Provider::Compatible => (&self.compatible_arguments, &self.compatible_key_file_env),
        }
    }

    /// Both local Python processes must ignore the shell's provider credentials,
    /// hosted settings and feedback destinations (including future feedback options).
    pub fn scrub_environment(&self, command: &mut Command) {
        for name in self
            .credential_environment
            .iter()
            .chain(&self.hosted_environment)
        {
            command.env_remove(name);
        }
        for (name, _) in std::env::vars_os() {
            if name.as_encoded_bytes().starts_with(b"SH_FEEDBACK_") {
                command.env_remove(name);
            }
        }
    }
}

#[derive(Deserialize)]
struct HelperReply<T> {
    ok: bool,
    key: Option<String>,
    info: Option<T>,
    error: Option<String>,
}

fn invoke_helper<T: serde::de::DeserializeOwned>(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    module: &str,
    payload: serde_json::Value,
    cancel: Option<&AtomicBool>,
) -> Result<HelperReply<T>, String> {
    let interpreter = paths.interpreter();
    if !interpreter.is_file() {
        return Err(format!(
            "The bundled Python is missing ({}). In a development checkout, run cargo xtask python <target> from desktop/.",
            interpreter.display()
        ));
    }
    let contract = LaunchContract::load(&paths.launch_contract())?;
    let mut command = Command::new(&interpreter);
    command
        .args(["-I", "-B", "-m", module])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    contract.scrub_environment(&mut command);
    command.env("PATH", path_env);
    if let Some(file) = ssl_cert_file {
        command.env("SSL_CERT_FILE", file);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start the bundled Python helper: {e}"))?;
    let timeout = if payload["action"] == "probe" {
        TEST_TIMEOUT
    } else {
        HELPER_TIMEOUT
    };
    let request = payload.to_string();
    drop(payload);
    {
        let mut stdin = child.stdin.take().expect("piped stdin");
        stdin
            .write_all(request.as_bytes())
            .map_err(|e| format!("Could not send request to provider helper: {e}"))?;
    }
    drop(request);
    // A provider with many models can return more than one pipe buffer.
    // Drain while the helper runs, or the child cannot finish writing and exit.
    let mut pipe = child.stdout.take().expect("piped stdout");
    let output = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        pipe.read_to_end(&mut bytes).map(|_| bytes)
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("The test was cancelled.".into());
            }
            Ok(None) if started.elapsed() < timeout => {
                std::thread::sleep(Duration::from_millis(50));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(
                    "The provider did not answer in time. Check your network and try again.".into(),
                );
            }
        }
    };
    let stdout = output
        .join()
        .map_err(|_| "Cannot read the provider reply.")?
        .map_err(|e| format!("Cannot read the provider reply: {e}"))?;
    let reply: HelperReply<T> = serde_json::from_slice(&stdout)
        .map_err(|_| format!("The provider helper failed ({status})."))?;
    if !reply.ok {
        return Err(reply
            .error
            .unwrap_or_else(|| "The provider rejected the request.".into()));
    }
    Ok(reply)
}

pub fn compatible<T: serde::de::DeserializeOwned>(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    payload: serde_json::Value,
    cancel: &AtomicBool,
) -> Result<T, String> {
    invoke_helper(
        paths,
        path_env,
        ssl_cert_file,
        "square_compatible",
        payload,
        Some(cancel),
    )?
    .info
    .ok_or_else(|| "No result from the provider helper.".to_string())
}

pub fn exchange_code(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    code: &str,
    verifier: &str,
) -> Result<(String, AccountInfo), String> {
    let reply = invoke_helper::<AccountInfo>(
        paths,
        path_env,
        ssl_cert_file,
        "mathagent.desktop_launch",
        serde_json::json!({
            "action": "exchange",
            "code": code,
            "code_verifier": verifier,
        }),
        None,
    )?;
    let key = reply
        .key
        .ok_or_else(|| "OpenRouter did not return an API key.".to_string())?;
    let info = reply.info.unwrap_or_default();
    Ok((key, info))
}

pub fn validate_key(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    provider: Provider,
    key: &str,
) -> Result<AccountInfo, String> {
    let action = match provider {
        Provider::OpenRouter => "key-info",
        Provider::Mistral => "mistral-info",
        Provider::Compatible => return Err("Connect and test this endpoint first.".into()),
    };
    let reply = invoke_helper::<AccountInfo>(
        paths,
        path_env,
        ssl_cert_file,
        "mathagent.desktop_launch",
        serde_json::json!({
            "action": action,
            "key": key.trim(),
        }),
        None,
    )?;
    Ok(reply.info.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn packaged_contract_matches_desktop_requirements() {
        let path =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../mathagent/desktop_launch.json");
        let contract = LaunchContract::load(&path).expect("valid desktop_launch.json");
        assert_eq!(contract.schema_version, 1);
        assert_eq!(contract.bind_host, "127.0.0.1");
        assert_eq!(contract.ready_prefix, "Open: http://");
        assert_eq!(contract.key_file_env, "OPENROUTER_API_KEY_FILE");
        assert_eq!(
            contract.harness_arguments,
            vec![
                "--gui",
                "--no-browser",
                "--gui-host",
                "127.0.0.1",
                "--backend",
                "openai",
                "--api-profile",
                "openrouter",
                "--allow-remote-model",
                "--assistant-concurrency",
                "5",
            ]
        );
    }

    #[test]
    fn rejects_unknown_schema_version() {
        let bad = r#"{
            "schema_version": 99,
            "bind_host": "127.0.0.1",
            "ready_prefix": "Open: http://",
            "harness_arguments": ["--gui"],
            "key_file_env": "OPENROUTER_API_KEY_FILE",
            "credential_environment": ["OPENROUTER_API_KEY_FILE"],
            "hosted_environment": [],
            "desktop_environment": {}
        }"#;
        assert!(LaunchContract::parse(bad).is_err());
    }
}
