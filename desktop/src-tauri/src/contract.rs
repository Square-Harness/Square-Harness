//! Shared desktop launch contract (`mathagent/desktop_launch.json`).
//!
//! The installed Python package ships `desktop_launch.json`, which defines the loopback bind,
//! readiness prefix, hosted OpenRouter arguments, key-file variable, scrubbed environment
//! variables and desktop-only feature switches.
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

pub const SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct LaunchContract {
    pub schema_version: u32,
    pub bind_host: String,
    pub ready_prefix: String,
    pub harness_arguments: Vec<String>,
    pub key_file_env: String,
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
        if contract.harness_arguments.is_empty()
            || contract.harness_arguments.iter().any(|arg| arg.is_empty())
        {
            return Err("desktop_launch.json must list non-empty harness_arguments.".into());
        }
        if !contract
            .credential_environment
            .iter()
            .any(|name| name == &contract.key_file_env)
        {
            return Err(
                "desktop_launch.json key_file_env must appear in credential_environment.".into(),
            );
        }
        Ok(contract)
    }

    pub fn scrubbed_vars(&self) -> impl Iterator<Item = &str> {
        self.credential_environment
            .iter()
            .chain(self.hosted_environment.iter())
            .map(String::as_str)
    }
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
