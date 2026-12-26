// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! A trial connection cannot replace a working one. Only the bundled launcher can
//! confirm a tested model, and a credential never follows an editable URL.
use crate::settings::{Paths, Provider, Settings, StorageKind};
use crate::{contract, secret, Launcher};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, Wry};
use url::{Host, Url};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Capabilities {
    chat: Option<bool>,
    stream: Option<bool>,
    routing: Option<bool>,
    tools: Option<bool>,
    required: Option<bool>,
    named: Option<bool>,
    steps: Option<bool>,
}

impl Capabilities {
    fn ready(&self) -> bool {
        [self.chat, self.stream, self.routing, self.tools]
            .iter()
            .all(|value| *value == Some(true))
    }
}

/// Exactly the non-secret profile sent to the desktop Python entry point.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Profile {
    pub profile_id: String,
    pub base_url: String,
    pub label: String,
    pub model: String,
    context: u64,
    output: u64,
    capabilities: Capabilities,
    no_key: bool,
}

impl Profile {
    // Bind storage to both endpoint and random connection revision. A settings
    // change alone must never redirect an existing secret to a different host.
    fn slot(&self) -> String {
        let scope = format!("{}\0{}", self.profile_id, self.base_url);
        format!("compatible-{:x}", Sha256::digest(scope.as_bytes()))
    }

    // Keep the consistency check with the secret, never in the settings,
    // WebView or chat. A raw replacement in the keychain or a value copied
    // from another connection must not inherit a tested model or paused work.
    fn stored_credential(&self, key: &str) -> String {
        let checksum = Sha256::new()
            .chain_update(self.slot())
            .chain_update(key)
            .finalize();
        format!("{checksum:x}:{key}")
    }

    fn checked_credential(&self, value: &str) -> Result<String, String> {
        let key = value
            .split_once(':')
            .map(|(_, key)| key)
            .unwrap_or_default();
        if key.is_empty() || self.stored_credential(key) != value {
            return Err(
                "The stored credential changed. Connect and test this endpoint again.".into(),
            );
        }
        Ok(key.to_owned())
    }

    fn validate(&self) -> Result<(), String> {
        validate_url(&self.base_url, self.no_key)?;
        if !self.capabilities.ready()
            || self.profile_id.len() != 32
            || !self.profile_id.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("Test the model with this endpoint before connecting.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Entry {
    profile: Profile,
    storage: StorageKind,
}

#[derive(Default)]
pub struct Connections {
    // Session metadata, including endpoints, never goes into settings.json.
    sessions: Vec<(Entry, Option<String>)>,
    active_session: Option<String>,
    draft: Option<Draft>,
}

struct Draft {
    cancel: Arc<AtomicBool>,
    entry: Entry,
    key: Option<String>,
    existing: bool,
}

impl Connections {
    pub fn clear_draft(&mut self) {
        self.draft = None;
    }

    pub fn is_session(&self) -> bool {
        self.active_session.is_some()
    }

    pub fn summary(&self, settings: &Settings) -> Value {
        let profiles: Vec<_> = settings
            .compatible
            .iter()
            .chain(self.sessions.iter().map(|(entry, _)| entry))
            .collect();
        json!({"profiles": profiles, "active": self.active_session.as_ref().or(settings.active_compatible.as_ref())})
    }

    fn resolve(
        &self,
        paths: &Paths,
        settings: &Settings,
        id: &str,
    ) -> Result<(Entry, Option<String>), String> {
        if let Some((entry, key)) = self
            .sessions
            .iter()
            .find(|(e, _)| e.profile.profile_id == id)
        {
            entry.profile.validate()?;
            return Ok((entry.clone(), key.clone()));
        }
        let entry = settings
            .compatible
            .iter()
            .find(|e| e.profile.profile_id == id)
            .ok_or("Select an available endpoint.")?;
        entry.profile.validate()?;
        if entry.profile.no_key || entry.storage == StorageKind::Session {
            return Err("Reconnect this local endpoint for the current session.".into());
        }
        let key = secret::load_key_with(paths, entry.profile.slot(), Some(entry.storage))
            .ok_or("Unlock your keychain or reconnect this endpoint.")?;
        Ok((entry.clone(), Some(entry.profile.checked_credential(&key)?)))
    }

    pub fn active(
        &self,
        paths: &Paths,
        settings: &Settings,
    ) -> Result<(Profile, Option<String>), String> {
        let id = self
            .active_session
            .as_ref()
            .or(settings.active_compatible.as_ref())
            .ok_or("Choose a compatible endpoint before opening the workspace.")?;
        self.resolve(paths, settings, id)
            .map(|(e, key)| (e.profile, key))
    }
}

fn validate_url(base: &str, no_key: bool) -> Result<(), String> {
    let invalid =
        "Enter the exact API base URL without credentials, query, fragment or trailing slash.";
    let parsed = Url::parse(base).map_err(|_| invalid)?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || base.ends_with('/')
        || parsed.as_str().trim_end_matches('/') != base
    {
        return Err(invalid.into());
    }
    let local = match parsed.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain(name)) => name == "localhost",
        None => false,
    };
    if (parsed.scheme() != "https" && !(local && parsed.scheme() == "http")) || (no_key && !local) {
        return Err(
            "Use HTTPS and an API key. Only loopback endpoints permit HTTP or no key.".into(),
        );
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct NewEndpoint {
    label: String,
    base_url: String,
    key: Option<String>,
    no_key: bool,
    storage: StorageKind,
}

impl NewEndpoint {
    fn prepare(self) -> Result<(Entry, Option<String>), String> {
        validate_url(&self.base_url, self.no_key)?;
        if self.label.trim().is_empty() || self.label.chars().any(char::is_control) {
            return Err("Enter a name for this connection.".into());
        }
        if self.no_key != self.key.is_none()
            || self.key.as_ref().is_some_and(|k| {
                k.is_empty()
                    || k.len() > 16_384
                    || !k.bytes().all(|b| b.is_ascii_graphic())
                    || self.label.contains(k)
                    || self.base_url.contains(k)
            })
        {
            return Err("Enter the API key only in the key field.".into());
        }
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| "Cannot create a connection ID.")?;
        let profile_id = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let profile = Profile {
            profile_id,
            label: self.label.trim().to_owned(),
            base_url: self.base_url,
            no_key: self.no_key,
            model: String::new(),
            context: 0,
            output: 0,
            capabilities: Capabilities::default(),
        };
        let storage = if self.no_key {
            StorageKind::Session
        } else {
            self.storage
        };
        Ok((Entry { profile, storage }, self.key))
    }
}

#[derive(Deserialize)]
struct Discovery {
    base_url: String,
    models: Vec<Value>,
    warning: Option<String>,
}

#[tauri::command]
pub async fn discover_compatible(
    app: AppHandle<Wry>,
    endpoint: Option<NewEndpoint>,
    profile_id: Option<String>,
) -> Result<Value, String> {
    let cancel = app.state::<Launcher>().begin_connection()?;
    tauri::async_runtime::spawn_blocking(move || {
        let launcher = app.state::<Launcher>();
        let existing = profile_id.is_some();
        let (entry, key) = match (endpoint, profile_id) {
            (Some(new), None) => new.prepare()?,
            (None, Some(id)) => launcher.compatible.lock().unwrap()
                .resolve(&launcher.paths, &Settings::load(&launcher.paths), &id)?,
            _ => return Err("Choose one connection to test.".to_string()),
        };
        let profile = &entry.profile;
        let info: Discovery = contract::compatible(
            &launcher.paths, &launcher.path_env(), launcher.ssl_cert_file(),
            json!({"action":"discover", "base_url":profile.base_url, "key":key, "no_key":profile.no_key}),
            &cancel,
        )?;
        let _idle = launcher.idle()?;
        if cancel.load(Ordering::Relaxed) || info.base_url != profile.base_url {
            return Err("Endpoint changed. Connect again.".into());
        }
        let result = json!({"profile":profile, "models":info.models, "warning":info.warning});
        launcher.compatible.lock().unwrap().draft = Some(Draft { cancel, entry, key, existing });
        Ok(result)
    }).await.map_err(|_| "Cannot check this endpoint.")?
}

#[tauri::command]
pub async fn probe_compatible(
    app: AppHandle<Wry>,
    profile_id: String,
    model: String,
    context: u64,
    output: u64,
) -> Result<Capabilities, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let launcher = app.state::<Launcher>();
        let (cancel, payload) = {
            let _idle = launcher.idle()?;
            let mut state = launcher.compatible.lock().unwrap();
            let draft = state
                .draft
                .as_mut()
                .filter(|d| d.entry.profile.profile_id == profile_id)
                .ok_or("Connect again before testing.")?;
            let p = &mut draft.entry.profile;
            p.capabilities = Capabilities::default();
            let payload = json!({"action":"probe", "base_url":p.base_url, "key":draft.key,
                "no_key":p.no_key, "model":model, "context":context, "output":output});
            (Arc::clone(&draft.cancel), payload)
        };
        let info: Capabilities = contract::compatible(
            &launcher.paths,
            &launcher.path_env(),
            launcher.ssl_cert_file(),
            payload,
            &cancel,
        )?;
        let _idle = launcher.idle()?;
        let mut state = launcher.compatible.lock().unwrap();
        let draft = state
            .draft
            .as_mut()
            .filter(|d| Arc::ptr_eq(&d.cancel, &cancel) && !cancel.load(Ordering::Relaxed))
            .ok_or("Connection changed. Test again.")?;
        let profile = &mut draft.entry.profile;
        profile.model = model;
        profile.context = context;
        profile.output = output;
        profile.capabilities = info.clone();
        Ok(info)
    })
    .await
    .map_err(|_| "Cannot test the model.")?
}

/// Explicit activation confirms the displayed recipient and the exact tested model.
/// Keep an older profile available if saving the new settings fails.
#[tauri::command]
pub fn save_compatible(
    launcher: State<Launcher>,
    profile_id: String,
    base_url: String,
    model: String,
    tested: bool,
) -> Result<(), String> {
    let _idle = launcher.idle()?;
    let paths = &launcher.paths;
    let mut settings = Settings::load(paths);
    let mut state = launcher.compatible.lock().unwrap();
    let (entry, key, new) = if tested {
        let draft = state
            .draft
            .as_ref()
            .filter(|d| !d.cancel.load(Ordering::Relaxed))
            .ok_or("Connect and test this endpoint first.")?;
        (draft.entry.clone(), draft.key.clone(), !draft.existing)
    } else {
        let (entry, key) = state.resolve(paths, &settings, &profile_id)?;
        (entry, key, false)
    };
    let p = &entry.profile;
    if p.profile_id != profile_id || p.base_url != base_url || p.model != model {
        return Err("The connection changed. Review it before opening.".into());
    }
    p.validate()?;
    let persistent = entry.storage != StorageKind::Session;
    if persistent {
        settings
            .compatible
            .retain(|e| e.profile.profile_id != profile_id);
        settings.compatible.push(entry.clone());
        if new {
            secret::store_key(
                paths,
                p.slot(),
                &p.stored_credential(key.as_deref().ok_or("Missing API key.")?),
                entry.storage,
            )?;
        }
    }
    settings.active_compatible = persistent.then_some(profile_id.clone());
    settings.provider = Provider::Compatible;
    if let Err(error) = settings.save(paths) {
        if persistent && new {
            secret::delete_key(paths, p.slot(), Some(entry.storage))?;
        }
        return Err(format!("Cannot save the provider settings: {error}"));
    }
    state.active_session = None;
    if !persistent {
        state
            .sessions
            .retain(|(e, _)| e.profile.profile_id != profile_id);
        state.sessions.push((entry, key));
        state.active_session = Some(profile_id);
    }
    drop(state);
    launcher.cancel_connection();
    Ok(())
}

#[tauri::command]
pub fn forget_compatible(launcher: State<Launcher>, profile_id: String) -> Result<(), String> {
    let _idle = launcher.idle()?;
    launcher.cancel_connection();
    let mut settings = Settings::load(&launcher.paths);
    let mut state = launcher.compatible.lock().unwrap();
    if let Some(entry) = settings
        .compatible
        .iter()
        .find(|e| e.profile.profile_id == profile_id)
    {
        secret::delete_key(&launcher.paths, entry.profile.slot(), Some(entry.storage))?;
        settings
            .compatible
            .retain(|e| e.profile.profile_id != profile_id);
        if settings.active_compatible.as_deref() == Some(&profile_id) {
            settings.active_compatible = None;
        }
        settings.save(&launcher.paths).map_err(|e| e.to_string())?;
    }
    if state.active_session.as_deref() == Some(&profile_id) {
        state.active_session = None;
    }
    state
        .sessions
        .retain(|(e, _)| e.profile.profile_id != profile_id);
    Ok(())
}

#[tauri::command]
pub fn cancel_compatible(launcher: State<Launcher>) {
    launcher.cancel_connection();
}
