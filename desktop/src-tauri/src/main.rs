// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Square Harness desktop launcher: starts the bundled harness and shows its interface.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod automatic;
mod command_card;
mod commands;
mod compatible;
mod contract;
mod everyday;
mod github_reads;
mod harness;
mod host_process;
mod lab;
#[cfg(target_os = "linux")]
mod linux_download;
mod logfile;
mod openrouter;
mod restricted;
mod secret;
mod selftest;
mod settings;
mod shellpath;
mod tex;
mod trash;
mod updates;
mod webview;

use harness::{Event, Harness, Launch, Running};
use serde_json::{json, Value};
use settings::{Access, AccountInfo, Paths, Provider, Settings, StorageKind};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use tauri::menu::{
    CheckMenuItemBuilder, Menu, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder,
};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewUrl, WindowEvent, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};
use tauri_plugin_opener::OpenerExt;
use webview::{launcher_page, main_window, HarnessOrigin};

const RELEASES: &str = "https://github.com/Square-Harness/Square-Harness/releases";

/// Logout, shutdown or `kill` stop the app like Cmd+Q: running work pauses first.
pub const TERMINATION_SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP];

fn termination_set() -> libc::sigset_t {
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for signal in TERMINATION_SIGNALS {
            libc::sigaddset(&mut set, signal);
        }
        set
    }
}

/// Block the termination signals in every thread (call before any thread starts), so that only
/// the thread in `wait_for_termination` receives them.
fn block_termination_signals() {
    let set = termination_set();
    unsafe { libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut()) };
}

fn wait_for_termination(app: AppHandle<Wry>) {
    std::thread::spawn(move || loop {
        let set = termination_set();
        let mut signal: libc::c_int = 0;
        if unsafe { libc::sigwait(&set, &mut signal) } == 0 {
            updates::skip(&app);
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || quit(&handle));
        }
    });
}

enum Phase {
    Idle,
    Active(Running),
    Pausing(Running, &'static str),
    Quitting(Running),
    Exiting,
}

struct Launcher {
    paths: Paths,
    harness: Arc<Harness>,
    origin: HarnessOrigin,
    path_env: Arc<OnceLock<String>>,
    /// Start, stop and navigation transitions run on the GUI thread.
    phase: Mutex<Phase>,
    failure: Mutex<Option<String>>,
    last_offline: AtomicBool,
    connection_cancel: Mutex<Option<Arc<AtomicBool>>>,
    session_accounts: Mutex<HashMap<&'static str, (String, AccountInfo)>>,
    compatible: Mutex<compatible::Connections>,
    tex: Arc<tex::Progress>,
    lab: Arc<Mutex<lab::Status>>,
    update: Mutex<Option<updates::Pending>>,
    _profile_lock: std::fs::File,
}

impl Launcher {
    /// Whether the open workspace uses a connection that quitting forgets.
    fn session_only(&self) -> bool {
        let settings = Settings::load(&self.paths);
        match settings.provider {
            Provider::Compatible => self.compatible.lock().unwrap().is_session(),
            provider => {
                settings.account(provider).is_none()
                    && self
                        .session_accounts
                        .lock()
                        .unwrap()
                        .contains_key(provider.id())
            }
        }
    }

    fn key(&self, settings: &Settings, provider: Provider) -> Option<String> {
        if settings.account(provider).is_some() {
            return secret::load_key(&self.paths, settings, provider);
        }
        self.session_accounts
            .lock()
            .unwrap()
            .get(provider.id())
            .map(|(key, _)| key.clone())
    }

    fn account(&self, settings: &Settings, provider: Provider) -> Option<AccountInfo> {
        settings.account(provider).cloned().or_else(|| {
            self.session_accounts
                .lock()
                .unwrap()
                .get(provider.id())
                .map(|(_, info)| info.clone())
        })
    }

    /// Connection, model changes and refresh all follow the same storage choice.
    /// Never serialize a session's account metadata, catalog or key into settings.
    fn save_account(
        &self,
        mut settings: Settings,
        provider: Provider,
        key: &str,
        info: AccountInfo,
    ) -> Result<(), String> {
        let session = info.storage == Some(StorageKind::Session);
        if !session {
            settings.set_account(provider, Some(info.clone()));
        }
        settings
            .save(&self.paths)
            .map_err(|e| format!("Cannot save the settings: {e}"))?;
        let mut accounts = self.session_accounts.lock().unwrap();
        if session {
            accounts.insert(provider.id(), (key.to_owned(), info));
        } else {
            accounts.remove(provider.id());
        }
        Ok(())
    }

    fn path_env(&self) -> String {
        self.path_env.get_or_init(shellpath::resolve).clone()
    }

    fn ssl_cert_file(&self) -> Option<PathBuf> {
        let inherited = std::env::var_os("SSL_CERT_FILE").is_some()
            || std::env::var_os("SSL_CERT_DIR").is_some();
        let certifi = self.paths.certifi();
        (!inherited && certifi.is_file()).then_some(certifi)
    }

    /// Trust roots for downloads made by the launcher itself (TinyTeX): an inherited
    /// SSL_CERT_FILE, else the bundled certifi file.
    fn trust_file(&self) -> Option<PathBuf> {
        self.ssl_cert_file()
            .or_else(|| std::env::var_os("SSL_CERT_FILE").map(PathBuf::from))
            .or_else(|| self.paths.certifi().is_file().then(|| self.paths.certifi()))
    }

    /// Even a forced reinstall requires the user's saved permission.
    fn prepare_tex(&self, force: bool) {
        let settings = Settings::load(&self.paths);
        if settings.tex_choice() != tex::Choice::Managed || (!force && tex::current(&self.paths)) {
            return;
        }
        tex::spawn(
            tex::Inputs {
                force,
                paths: self.paths.clone(),
                trust: self.trust_file(),
                path_env: Arc::clone(&self.path_env),
                log: Arc::clone(&self.harness.log),
            },
            Arc::clone(&self.tex),
        );
    }

    fn tex_status(&self) -> tex::Status {
        let settings = Settings::load(&self.paths);
        if settings.tex_choice() == tex::Choice::System {
            return tex::Status::System;
        }
        let current = self.tex.status.lock().unwrap().clone();
        match current {
            tex::Status::Preparing { .. } | tex::Status::Failed { .. } => current,
            _ => tex::status(&self.paths, tex::Choice::Managed),
        }
    }

    /// The folder where the harness finds `latexmk` with system LaTeX (the same PATH).
    fn system_tex(&self) -> Option<PathBuf> {
        tex::find_on(&self.path_env(), "latexmk").and_then(|file| file.parent().map(PathBuf::from))
    }

    fn idle(&self) -> Result<std::sync::MutexGuard<'_, Phase>, String> {
        let phase = self.phase.lock().unwrap();
        if matches!(*phase, Phase::Idle) {
            Ok(phase)
        } else {
            Err("Wait for Square Harness to pause and try again.".into())
        }
    }

    fn begin_connection(&self) -> Result<Arc<AtomicBool>, String> {
        let _idle = self.idle()?;
        self.cancel_connection();
        let cancel = Arc::new(AtomicBool::new(false));
        *self.connection_cancel.lock().unwrap() = Some(Arc::clone(&cancel));
        Ok(cancel)
    }

    fn cancel_connection(&self) {
        if let Some(flag) = self.connection_cancel.lock().unwrap().take() {
            flag.store(true, Ordering::Relaxed);
        }
        self.compatible.lock().unwrap().clear_draft();
    }
}

fn show(app: &AppHandle<Wry>, view: &str) {
    if let Some(window) = main_window(app) {
        let _ = window.navigate(launcher_page(view));
    }
}

/// Claim a launch before yielding to the GUI loop. A repeated request is harmless
/// during startup, while the harness runs, and while it settles a stop.
fn start_harness(app: &AppHandle<Wry>, offline: bool) -> Result<(), String> {
    let launcher = app.state::<Launcher>();
    let mut phase = launcher.phase.lock().unwrap();
    if !matches!(*phase, Phase::Idle) {
        return Ok(());
    }

    launcher.cancel_connection();
    launcher.last_offline.store(offline, Ordering::Relaxed);
    let mut settings = Settings::load(&launcher.paths);
    let workspace = settings.workspace_or_default();
    if settings.workspace.is_none() || settings.legacy_tex() {
        // Continuing through setup without opting in keeps downloads disabled.
        if settings.legacy_tex() {
            settings.set_tex_choice(tex::Choice::System);
        }
        settings.workspace = Some(workspace.clone());
        settings
            .save(&launcher.paths)
            .map_err(|error| format!("Cannot save the settings: {error}"))?;
    }
    let mut provider = settings.provider;
    // A no-key loopback profile can still make requests. Offline must never load it.
    if offline && provider == Provider::Compatible {
        provider = Provider::OpenRouter;
    }
    let mut recipient = provider.id().to_owned();
    let mut compatible_catalog = None;
    let api_key = if offline {
        None
    } else if provider == Provider::Compatible {
        let (profile, key) = launcher
            .compatible
            .lock()
            .unwrap()
            .active(&launcher.paths, &settings)?;
        recipient = format!("{} · {}", profile.label, profile.base_url);
        compatible_catalog = Some(harness::Catalog::Compatible(profile));
        key
    } else {
        let key = launcher
            .key(&settings, settings.provider)
            .ok_or("The saved key is unavailable. Reconnect or open without a model.")?;
        Some(key)
    };
    let catalog = if provider == Provider::Mistral {
        let selected = launcher
            .account(&settings, provider)
            .as_ref()
            .and_then(AccountInfo::selection);
        if selected.is_none() {
            if !offline {
                return Err("Choose a Mistral model before opening the workspace.".into());
            }
            // Offline access is available even before a model has been chosen.
            // Use the built-in catalog without loading any other credential.
            provider = Provider::OpenRouter;
            recipient = provider.id().to_owned();
        }
        selected.map(|(model, models)| harness::Catalog::Mistral(model, models))
    } else {
        compatible_catalog
    };
    let launch = Launch {
        commands: Some(command_card::connect(
            app,
            &workspace,
            &recipient,
            api_key.as_deref(),
        )?),
        workspace,
        provider,
        catalog,
        path_env: Arc::clone(&launcher.path_env),
        ssl_cert_file: launcher.ssl_cert_file(),
        api_key,
        port: None,
        tex_bin: match settings.tex_choice() {
            tex::Choice::Managed => tex::bin_dir(&launcher.paths),
            tex::Choice::System => None,
        },
    };
    let handle = app.clone();
    let running = launcher
        .harness
        .start(launch, move |event| {
            let handle_for_event = handle.clone();
            let _ = handle.run_on_main_thread(move || harness_event(&handle_for_event, event));
        })
        .map_err(|error| format!("Cannot start the harness supervisor: {error}"))?;

    *phase = Phase::Active(running);
    drop(phase);
    *launcher.failure.lock().unwrap() = None;
    *launcher.origin.write().unwrap() = None;
    show(app, "starting");
    Ok(())
}

fn show_failure(app: &AppHandle<Wry>, message: String) {
    let launcher = app.state::<Launcher>();
    *launcher.failure.lock().unwrap() = Some(message);
    show(app, "crashed");
}

fn harness_event(app: &AppHandle<Wry>, event: Event) {
    let launcher = app.state::<Launcher>();
    let mut phase = launcher.phase.lock().unwrap();
    if let Event::Ready(url) = event {
        if matches!(*phase, Phase::Active(_)) {
            drop(phase);
            if let Err(error) = command_card::enable(app, &url) {
                command_card::shutdown(app);
                show_failure(app, format!("Could not enable chat controls: {error}"));
                return;
            }
            *launcher.origin.write().unwrap() = Some(url.origin());
            if let Some(window) = main_window(app) {
                let _ = window.navigate(url);
            }
        }
        return;
    }
    let previous = std::mem::replace(&mut *phase, Phase::Idle);
    if matches!(previous, Phase::Quitting(_) | Phase::Exiting) {
        *phase = Phase::Exiting;
    }
    drop(phase);
    command_card::shutdown(app);
    *launcher.origin.write().unwrap() = None;
    match previous {
        Phase::Active(_) => match event {
            Event::Exited { code } => show_failure(
                app,
                match code {
                    Some(code) => format!("The harness stopped unexpectedly (exit code {code})."),
                    None => "The harness stopped unexpectedly.".into(),
                },
            ),
            Event::Failed(message) => show_failure(app, message),
            _ => {}
        },
        Phase::Pausing(_, view) => show(app, view),
        Phase::Quitting(_) => {
            if !updates::install_on_exit(app) {
                app.exit(0)
            }
        }
        _ => {}
    }
}

fn stop_then_show(app: &AppHandle<Wry>, view: &'static str) {
    command_card::shutdown(app);
    let launcher = app.state::<Launcher>();
    launcher.cancel_connection();
    let mut phase = launcher.phase.lock().unwrap();
    match std::mem::replace(&mut *phase, Phase::Idle) {
        Phase::Active(running) => {
            running.request_stop();
            *phase = Phase::Pausing(running, view);
            drop(phase);
            show(app, "pausing");
        }
        Phase::Pausing(running, _) => *phase = Phase::Pausing(running, view),
        Phase::Idle => {
            drop(phase);
            show(app, view);
        }
        exiting => *phase = exiting,
    }
}

/// What `leave` is doing: nothing, waiting for the page to count its drafts, waiting for the user's answer, or for the
/// page to save.
static LEAVING: AtomicU8 = AtomicU8::new(0);

/// Where the user is going once the page has saved, with the word that lets it save.
type Saving = (String, &'static str, fn(&AppHandle<Wry>));
static SAVING: Mutex<Option<Saving>> = Mutex::new(None);

pub fn saving(word: &str) -> bool {
    matches!(&*SAVING.lock().unwrap(), Some((expected, ..)) if expected == word)
}

/// The page did what it could. A file that was not saved keeps the app open. Otherwise leave as if asked again: a text
/// typed meanwhile asks its question.
pub fn saved(
    app: &AppHandle<Wry>,
    word: &str,
    failed: &[(String, String)],
) -> Result<(), String> {
    let (_, verb, then) = {
        let mut saving = SAVING.lock().unwrap();
        let found = saving.take_if(|(expected, ..)| expected == word);
        found.ok_or("Save the files again.")?
    };
    LEAVING.store(0, Ordering::SeqCst);
    let main = app.clone();
    if failed.is_empty() {
        return app
            .run_on_main_thread(move || leave(&main, verb, then))
            .map_err(|e| e.to_string());
    }
    let list: Vec<_> = failed
        .iter()
        .map(|(name, why)| format!("{name}: {why}"))
        .collect();
    let mut list = list.join("\n");
    list.retain(|c| c == '\n' || !c.is_control());
    app.dialog()
        .message(format!("Nothing was closed. Not saved:\n\n{list}"))
        .title("Some files were not saved")
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
    Ok(())
}

/// Settings of LaTeX, from the menu and from a file that could not be compiled.
pub(crate) fn tex_settings(app: &AppHandle<Wry>) {
    if matches!(*app.state::<Launcher>().phase.lock().unwrap(), Phase::Idle) {
        stop_then_show(app, "setup");
        return;
    }
    let handle = app.clone();
    app.dialog()
        .message("Opening setup pauses research and stops running desktop commands.")
        .title("LaTeX Settings")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Open Setup".into(),
            "Cancel".into(),
        ))
        .show(move |accepted| {
            if accepted {
                let main = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    leave(&main, "Leave", |app| stop_then_show(app, "setup"))
                });
            }
        });
}

/// The page is about to go. Ask first when it holds unsaved changes. A page that cannot answer never keeps the app open:
/// nothing is asked when it fails, and a second request goes ahead, or asks again when the page has not finished saving.
/// `verb`: what the buttons call it.
fn leave(app: &AppHandle<Wry>, verb: &'static str, then: fn(&AppHandle<Wry>)) {
    if LEAVING
        .compare_exchange(3, 0, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        *SAVING.lock().unwrap() = None;
    }
    match LEAVING.compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst) {
        Err(2) => return, // the question is on screen
        Err(_) => {
            LEAVING.store(0, Ordering::SeqCst);
            return then(app);
        }
        Ok(_) => {}
    }
    let handle = app.clone();
    let counted = move |answer: String| {
        let drafts = answer.trim().parse::<usize>().unwrap_or(0);
        let next = if drafts == 0 { 0 } else { 2 };
        let turn = LEAVING.compare_exchange(1, next, Ordering::SeqCst, Ordering::SeqCst);
        if turn.is_err() {
            return; // a second request went ahead
        }
        let main = handle.clone();
        if drafts == 0 {
            let _ = handle.run_on_main_thread(move || then(&main));
            return;
        }
        let message = match drafts {
            1 => "A file has unsaved changes.".into(),
            n => format!("{n} files have unsaved changes."),
        };
        let save = format!("Save and {verb}");
        let lose = format!("{verb} Without Saving");
        handle
            .dialog()
            .message(message)
            .title("Unsaved changes")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::YesNoCancelCustom(
                save.clone(),
                lose.clone(),
                "Cancel".into(),
            ))
            .show_with_result(move |answer| {
                // Only a button's own answer counts. The dialog closed in any other way changes nothing.
                LEAVING.store(0, Ordering::SeqCst);
                match answer {
                    MessageDialogResult::Custom(chosen) if chosen == lose => {
                        let handle = main.clone();
                        let _ = main.run_on_main_thread(move || then(&handle));
                    }
                    MessageDialogResult::Custom(chosen) if chosen == save => {
                        save_first(&main, verb, then)
                    }
                    _ => {}
                }
            });
    };
    let script = "(window.squareUnsavedPaths?.() ?? []).length";
    if !main_window(app).is_some_and(|w| w.eval_with_callback(script, counted).is_ok()) {
        LEAVING.store(0, Ordering::SeqCst);
        then(app);
    }
}

/// The page saves its texts (command_bridge.js), then says so (`saved`). While it does not, the app stays open.
fn save_first(app: &AppHandle<Wry>, verb: &'static str, then: fn(&AppHandle<Wry>)) {
    let mut bytes = [0u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        return;
    }
    let word = format!("{:032x}", u128::from_be_bytes(bytes));
    let script = format!("window.squareLeave('{word}')");
    *SAVING.lock().unwrap() = Some((word, verb, then));
    LEAVING.store(3, Ordering::SeqCst);
    if !main_window(app).is_some_and(|w| w.eval(script).is_ok()) {
        LEAVING.store(0, Ordering::SeqCst);
    }
}

fn quit(app: &AppHandle<Wry>) {
    command_card::shutdown(app);
    let launcher = app.state::<Launcher>();
    launcher.cancel_connection();
    let mut phase = launcher.phase.lock().unwrap();
    match std::mem::replace(&mut *phase, Phase::Exiting) {
        Phase::Active(running) | Phase::Pausing(running, _) => {
            running.request_stop();
            *phase = Phase::Quitting(running);
            drop(phase);
            show(app, "pausing");
        }
        Phase::Idle => {
            drop(phase);
            if !updates::install_on_exit(app) {
                app.exit(0);
            }
        }
        exiting => *phase = exiting,
    }
}

// Do not let a late callback or validation replace a more recent provider choice.
fn persist_connection(
    launcher: &Launcher,
    cancel: &AtomicBool,
    provider: Provider,
    key: &str,
    storage: StorageKind,
    mut info: AccountInfo,
) -> Result<AccountInfo, String> {
    let _idle = launcher.idle()?;
    let mut pending = launcher.connection_cancel.lock().unwrap();
    if cancel.load(Ordering::Relaxed) {
        return Err("Connection cancelled.".into());
    }
    *pending = None;
    let paths = &launcher.paths;
    let mut settings = Settings::load(paths);
    if provider == Provider::Mistral {
        // A new key may bill another account. Confirm its model when opening.
        info.update_catalog(None)?;
    }
    if let Some(current) = settings.account(provider) {
        if storage == StorageKind::Session
            || (storage == StorageKind::File && current.storage != Some(StorageKind::File))
        {
            return Err("Forget the saved key before changing to this storage option.".into());
        }
    }
    info.storage = Some(secret::store_key(paths, provider, key, storage)?);
    settings.provider = provider;
    if settings.workspace.is_none() {
        settings.workspace = Some(Settings::default_workspace());
    }
    launcher
        .save_account(settings, provider, key.trim(), info.clone())
        .map_err(|error| match storage {
            StorageKind::Session => error,
            _ => format!("The key was saved. {error}"),
        })?;
    Ok(info)
}

fn format_credit_summary(info: &AccountInfo) -> String {
    let mut lines = Vec::new();
    if let Some(label) = &info.label {
        lines.push(format!("Key: {label}"));
    }
    if let (Some(rem), Some(lim)) = (info.limit_remaining, info.limit) {
        lines.push(format!("Key limit remaining: ${rem:.2} of ${lim:.2}"));
    } else if let Some(lim) = info.limit {
        lines.push(format!("Key limit: ${lim:.2}"));
    }
    if let Some(usage) = info.usage {
        lines.push(format!("Key usage: ${usage:.2}"));
    }
    if let Some(credits) = info.credits_remaining {
        lines.push(format!("Account credit remaining: ${credits:.2}"));
    }
    if let Some(exp) = &info.expires_at {
        lines.push(format!("Expires: {exp}"));
    }
    for warning in &info.warnings {
        lines.push(format!("Note: {warning}"));
    }
    if lines.is_empty() {
        "Connected to OpenRouter (no limit or balance details reported).".into()
    } else {
        lines.join("\n")
    }
}

// ---- Launcher controls are unavailable to the chat origin. ----

/// Polling background work must never repeatedly open the user's keychain. Async: finding
/// system LaTeX can ask the login shell for PATH once.
#[tauri::command]
async fn launcher_progress(app: AppHandle<Wry>) -> Value {
    let launcher = app.state::<Launcher>();
    let settings = Settings::load(&launcher.paths);
    json!({
        "tex": launcher.tex_status(),
        "system_tex": launcher.system_tex().map(|folder| folder.display().to_string()),
        "tex_choice": settings.tex_choice(),
        "legacy_tex": settings.legacy_tex(),
        "lab": *launcher.lab.lock().unwrap(),
    })
}

/// Display-only metadata. No extra capability or server endpoint is needed for About.
fn desktop_build(app: &AppHandle<Wry>) -> String {
    let channel = if app.config().identifier.ends_with(".preview")
        || !app.package_info().version.pre.is_empty()
    {
        "Preview"
    } else if option_env!("RELEASE_TAG").is_some_and(|tag| !tag.is_empty()) {
        "Release"
    } else if option_env!("GITHUB_RUN_NUMBER").is_some() {
        "CI"
    } else {
        "Development"
    };
    let version = app.package_info().version.to_string();
    // Dev builds use the version in tauri.conf.json. Packaged apps override
    // that value, and macOS bundles keep only the numeric components.
    let harness = include_str!("../../../mathagent/__init__.py")
        .lines()
        .find_map(|s| s.strip_prefix("__version__ = '")?.strip_suffix('\''))
        .filter(|s| *s != version)
        .map(|s| format!(" · Harness {s}"))
        .unwrap_or_default();
    format!(
        "Square Desktop {channel} {version}{harness} · {} {} · {}",
        std::env::consts::OS,
        std::env::consts::ARCH,
        env!("SQUARE_BUILD_SOURCE"),
    )
}

#[tauri::command]
fn launcher_state(app: AppHandle<Wry>, launcher: State<Launcher>) -> Value {
    let settings = Settings::load(&launcher.paths);
    let workspace = settings.workspace_or_default();
    let available = |provider| {
        launcher
            .key(&settings, provider)
            .and_then(|_| launcher.account(&settings, provider))
    };
    let saved = |provider| {
        settings
            .account(provider)
            .map(|account| account.storage.unwrap_or(StorageKind::Keychain))
    };
    let openrouter = available(Provider::OpenRouter);
    let mistral = available(Provider::Mistral);
    let compatible = launcher.compatible.lock().unwrap().summary(&settings);
    let active = match settings.provider {
        Provider::OpenRouter => openrouter.is_some(),
        Provider::Mistral => mistral.is_some(),
        Provider::Compatible => compatible["active"].is_string(),
    };
    let access = if active {
        Access::Connected
    } else {
        Access::None
    };
    json!({
        "version": app.package_info().version.to_string(),
        "build": desktop_build(&app),
        "workspace": workspace,
        "workspace_chosen": settings.workspace.is_some(),
        "folder_warning": settings::folder_warning(&workspace),
        "access": access,
        "provider": settings.provider,
        "saved": {"openrouter": saved(Provider::OpenRouter), "mistral": saved(Provider::Mistral)},
        "openrouter": openrouter,
        "mistral": mistral,
        "compatible": compatible,
        "running": !matches!(*launcher.phase.lock().unwrap(), Phase::Idle),
        "failure": *launcher.failure.lock().unwrap(),
        "log_tail": launcher.harness.log.tail(),
    })
}

#[tauri::command]
async fn choose_folder(app: AppHandle<Wry>) -> Option<Value> {
    let launcher = app.state::<Launcher>();
    let settings = Settings::load(&launcher.paths);
    let picked = app
        .dialog()
        .file()
        .set_title("Choose the folder for your Square Harness work")
        .set_directory(
            settings
                .workspace_or_default()
                .parent()
                .unwrap_or(&settings::home()),
        )
        .blocking_pick_folder()?;
    let path = picked.into_path().ok()?;
    let _idle = launcher.idle().ok()?;
    let mut settings = Settings::load(&launcher.paths);
    settings.workspace = Some(path.clone());
    settings.save(&launcher.paths).ok()?;
    Some(json!({ "workspace": path, "folder_warning": settings::folder_warning(&path) }))
}

#[tauri::command]
fn start(app: AppHandle<Wry>, offline: Option<bool>) -> Result<(), String> {
    start_harness(&app, offline.unwrap_or(false))
}

#[tauri::command]
fn restart(app: AppHandle<Wry>) -> Result<(), String> {
    let offline = app.state::<Launcher>().last_offline.load(Ordering::Relaxed);
    start_harness(&app, offline)
}

/// Bind a loopback callback listener, launch the system browser to OpenRouter PKCE auth,
/// exchange the one-use code over HTTPS, and save the key only after validation succeeds.
#[tauri::command]
async fn connect_openrouter(
    app: AppHandle<Wry>,
    storage: StorageKind,
    limit: Option<f64>,
    expiration: Option<String>,
) -> Result<AccountInfo, String> {
    let launcher = app.state::<Launcher>();
    let prepared = openrouter::prepare_oauth(limit, expiration.as_deref())?;
    let cancel = launcher.begin_connection()?;

    app.opener()
        .open_url(prepared.auth_url.as_str(), None::<&str>)
        .map_err(|e| {
            launcher.cancel_connection();
            format!("Could not open the browser for OpenRouter sign-in: {e}")
        })?;

    let ssl = launcher.ssl_cert_file();
    let path_env = launcher.path_env();
    let paths = launcher.paths.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let code = openrouter::wait_for_callback(
            prepared.listener,
            &prepared.pkce.state,
            &cancel,
            openrouter::OAUTH_TIMEOUT,
        )
        .map_err(|e| e.to_string())?;
        let (key, info) =
            contract::exchange_code(&paths, &path_env, ssl, &code, &prepared.pkce.verifier)?;
        persist_connection(
            &app.state::<Launcher>(),
            &cancel,
            Provider::OpenRouter,
            &key,
            storage,
            info,
        )
        .map_err(|error| {
            format!(
                "{error} OpenRouter issued a key. Revoke it in your OpenRouter account if unused."
            )
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn cancel_openrouter_connect(launcher: State<Launcher>) {
    launcher.cancel_connection();
}

/// Validate against the chosen provider before changing either the key or the selection.
async fn save_provider_key(
    app: AppHandle<Wry>,
    provider: Provider,
    key: String,
    storage: StorageKind,
) -> Result<AccountInfo, String> {
    let launcher = app.state::<Launcher>();
    let cancel = launcher.begin_connection()?;
    let ssl = launcher.ssl_cert_file();
    let path_env = launcher.path_env();
    tauri::async_runtime::spawn_blocking(move || {
        let launcher = app.state::<Launcher>();
        let info = contract::validate_key(&launcher.paths, &path_env, ssl, provider, &key)?;
        persist_connection(&launcher, &cancel, provider, &key, storage, info)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_openrouter_key(
    app: AppHandle<Wry>,
    key: String,
    storage: StorageKind,
) -> Result<AccountInfo, String> {
    save_provider_key(app, Provider::OpenRouter, key, storage).await
}

#[tauri::command]
async fn save_mistral_key(
    app: AppHandle<Wry>,
    key: String,
    storage: StorageKind,
) -> Result<AccountInfo, String> {
    save_provider_key(app, Provider::Mistral, key, storage).await
}

#[tauri::command]
fn select_provider(
    launcher: State<Launcher>,
    provider: Provider,
    model: Option<String>,
) -> Result<(), String> {
    if provider == Provider::Compatible {
        return Err("Confirm the compatible endpoint before opening.".into());
    }
    let _idle = launcher.idle()?;
    launcher.cancel_connection();
    let mut settings = Settings::load(&launcher.paths);
    let key = launcher
        .key(&settings, provider)
        .ok_or("Connect this provider before switching to it.")?;
    let mut info = launcher
        .account(&settings, provider)
        .ok_or("Connect this provider first.")?;
    if provider == Provider::Mistral {
        info.select_model(model.as_deref().ok_or("Choose a Mistral model.")?)?;
    }
    settings.provider = provider;
    launcher.save_account(settings, provider, &key, info)
}

async fn refresh_provider_info(
    app: AppHandle<Wry>,
    provider: Provider,
) -> Result<AccountInfo, String> {
    let launcher = app.state::<Launcher>();
    let settings = Settings::load(&launcher.paths);
    let Some(key) = launcher.key(&settings, provider) else {
        return Err("Connect this provider first.".into());
    };
    let ssl = launcher.ssl_cert_file();
    let path_env = launcher.path_env();
    tauri::async_runtime::spawn_blocking(move || {
        let launcher = app.state::<Launcher>();
        let paths = &launcher.paths;
        let mut info = contract::validate_key(paths, &path_env, ssl, provider, &key)?;
        let _phase = launcher.phase.lock().unwrap();
        let current = Settings::load(paths);
        if launcher.key(&current, provider).as_deref() != Some(key.as_str()) {
            return Err("Provider access changed during the account check.".into());
        }
        let previous = launcher
            .account(&current, provider)
            .ok_or("Provider access changed during the account check.")?;
        if provider == Provider::Mistral {
            info.update_catalog(Some(&previous))?;
        }
        info.storage = previous.storage;
        launcher.save_account(current, provider, &key, info.clone())?;
        Ok(info)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn refresh_openrouter_info(app: AppHandle<Wry>) -> Result<AccountInfo, String> {
    refresh_provider_info(app, Provider::OpenRouter).await
}

#[tauri::command]
async fn refresh_mistral_info(app: AppHandle<Wry>) -> Result<AccountInfo, String> {
    refresh_provider_info(app, Provider::Mistral).await
}

fn forget_provider(launcher: &Launcher, provider: Provider) -> Result<(), String> {
    let _idle = launcher.idle()?;
    launcher.cancel_connection();
    let mut settings = Settings::load(&launcher.paths);
    if let Some(account) = settings.account(provider) {
        secret::delete_key(&launcher.paths, provider, account.storage)?;
    }
    settings.set_account(provider, None);
    settings.save(&launcher.paths).map_err(|e| e.to_string())?;
    launcher
        .session_accounts
        .lock()
        .unwrap()
        .remove(provider.id());
    Ok(())
}

#[tauri::command]
fn forget_openrouter(launcher: State<Launcher>) -> Result<(), String> {
    forget_provider(&launcher, Provider::OpenRouter)
}

#[tauri::command]
fn forget_mistral(launcher: State<Launcher>) -> Result<(), String> {
    forget_provider(&launcher, Provider::Mistral)
}

/// Use the app's TinyTeX (prepared now if needed) or the LaTeX already installed on the computer.
/// The harness picks the change up at its next start.
#[tauri::command]
fn set_tex_choice(launcher: State<Launcher>, choice: tex::Choice) -> Result<tex::Status, String> {
    let _idle = launcher.idle()?;
    let mut settings = Settings::load(&launcher.paths);
    if choice == tex::Choice::Managed
        && launcher.tex.running.load(Ordering::SeqCst)
        && launcher.tex.cancel.load(Ordering::SeqCst)
    {
        return Err("TinyTeX is still stopping. Try again in a moment.".into());
    }
    settings.set_tex_choice(choice);
    settings.save(&launcher.paths).map_err(|e| e.to_string())?;
    if choice == tex::Choice::System {
        launcher.tex.cancel.store(true, Ordering::SeqCst);
    } else {
        if !launcher.tex.running.load(Ordering::SeqCst) {
            *launcher.tex.status.lock().unwrap() = tex::status(&launcher.paths, choice);
        }
        launcher.prepare_tex(false);
    }
    Ok(launcher.tex_status())
}

#[tauri::command]
fn install_tex_again(launcher: State<Launcher>) -> Result<tex::Status, String> {
    let _idle = launcher.idle()?;
    launcher.prepare_tex(true);
    Ok(launcher.tex_status())
}

fn describe_tex(status: &tex::Status, system: Option<PathBuf>) -> String {
    match status {
        tex::Status::System => match system {
            Some(folder) => format!("Square Harness uses your LaTeX in {}. To use TinyTeX instead, open Workspace → LaTeX Settings.", folder.display()),
            None => "No LaTeX was found on this computer. To compile write-ups, enable TinyTeX in Workspace → LaTeX Settings.".into(),
        },
        tex::Status::Missing => "TinyTeX is not ready. Choose Reinstall TinyTeX in Workspace → LaTeX Settings.".into(),
        tex::Status::Preparing { step, percent } => match percent {
            Some(p) => format!("{step}: {p}%. You can keep working; documents compile once it is ready."),
            None => format!("{step}… You can keep working; documents compile once it is ready."),
        },
        tex::Status::Ready { release, megabytes } => format!(
            "LaTeX is ready: TinyTeX {release}, {megabytes} MB in the app's data folder. Missing packages are installed when a document needs them."
        ),
        tex::Status::Failed { reason } => format!(
            "LaTeX could not be prepared: {reason}\n\nYour work is safe; documents cannot be compiled until LaTeX is ready."
        ),
    }
}

#[tauri::command]
fn show_log(app: AppHandle<Wry>) -> Result<(), String> {
    let launcher = app.state::<Launcher>();
    let path = launcher.harness.log.path().clone();
    if !path.is_file() {
        return Err("No log has been written yet.".into());
    }
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_link(app: AppHandle<Wry>, url: String) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|e| e.to_string())?;
    if parsed.scheme() != "https" {
        return Err("Only https links can be opened.".into());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn quit_app(app: AppHandle<Wry>) {
    quit(&app);
}

// ---- Menu ----

fn menu(app: &AppHandle<Wry>) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    // The system's Quit ends the app at once. This one pauses the research first and says so.
    #[cfg(target_os = "macos")]
    if let Some(first) = menu.items()?.first().and_then(|item| item.as_submenu()) {
        if let Some(system) = first.items()?.last() {
            first.remove(system)?;
        }
        let quit = MenuItemBuilder::with_id("quit", "Quit Square Harness").accelerator("Cmd+Q");
        first.append(&quit.build(app)?)?;
    }
    let check = MenuItemBuilder::with_id("check_updates", "Check for Updates…").build(app)?;
    let automatic = CheckMenuItemBuilder::with_id("auto_updates", "Check for Updates Daily")
        .checked(updates::is_automatic(app))
        .build(app)?;
    let workspace = SubmenuBuilder::new(app, "Workspace")
        .item(&MenuItemBuilder::with_id("change_folder", "Change Folder…").build(app)?)
        .item(&MenuItemBuilder::with_id("reconnect", "Model Provider…").build(app)?)
        .item(&MenuItemBuilder::with_id("credit", "OpenRouter Credit and Usage").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id("tex_status", "LaTeX Status").build(app)?)
        .item(&MenuItemBuilder::with_id("tex_settings", "LaTeX Settings…").build(app)?)
        .item(&MenuItemBuilder::with_id("lab_status", "Python Lab Status").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id("show_log", "Show Log").build(app)?)
        .item(&check)
        .item(&automatic)
        .item(&MenuItemBuilder::with_id("releases", "Releases").build(app)?)
        .item(&MenuItemBuilder::with_id("licences", "Licences").build(app)?)
        .item(&MenuItemBuilder::with_id("desktop_about", "About Square Desktop").build(app)?)
        .build()?;
    menu.append(&workspace)?;
    app.manage(updates::Items {
        check,
        automatic,
        downloading: AtomicBool::new(false),
        saved: Mutex::new(()),
    });
    Ok(menu)
}

fn on_menu(app: &AppHandle<Wry>, id: &str) {
    match id {
        "desktop_about" => {
            app.dialog()
                .message(desktop_build(app))
                .title("About Square Desktop")
                .show(|_| {});
        }
        "change_folder" => leave(app, "Leave", |app| stop_then_show(app, "setup")),
        "reconnect" => leave(app, "Leave", |app| stop_then_show(app, "access")),
        "credit" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let message = match refresh_openrouter_info(handle.clone()).await {
                    Ok(info) => format_credit_summary(&info),
                    Err(error) => error,
                };
                handle
                    .dialog()
                    .message(message)
                    .kind(MessageDialogKind::Info)
                    .title("OpenRouter credit and usage")
                    .show(|_| {});
            });
        }
        "tex_settings" => tex_settings(app),
        "tex_status" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let launcher = handle.state::<Launcher>();
                handle
                    .dialog()
                    .message(describe_tex(&launcher.tex_status(), launcher.system_tex()))
                    .kind(MessageDialogKind::Info)
                    .title("LaTeX")
                    .show(|_| {});
            });
        }
        "lab_status" => {
            let launcher = app.state::<Launcher>();
            let status = launcher.lab.lock().unwrap().clone();
            app.dialog()
                .message(lab::describe(&status))
                .kind(MessageDialogKind::Info)
                .title("Python Lab")
                .show(|_| {});
        }
        "show_log" => {
            let _ = show_log(app.clone());
        }
        "quit" => quit(app),
        "check_updates" => updates::check(app),
        "auto_updates" => updates::set_automatic(app),
        "releases" => {
            let _ = app.opener().open_url(RELEASES, None::<&str>);
        }
        "licences" => {
            if let Ok(resources) = app.path().resource_dir() {
                let _ = app
                    .opener()
                    .reveal_item_in_dir(resources.join("legal").join("README.txt"));
            }
        }
        _ => {}
    }
}

fn main() {
    if std::env::args().skip(1).any(|arg| arg == "--self-test") {
        std::process::exit(selftest::run());
    }
    block_termination_signals();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = main_window(app) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        // The native WebView handlers own navigation, including links on the harness
        // origin where opener IPC is intentionally unavailable.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            settings::set_application_id(&app.config().identifier);
            let command_script = command_card::initialize(app.handle())?;
            let data = app.path().app_data_dir()?;
            settings::private_dir(&data)?;
            let profile_lock = settings::lock_profile(&data)?;
            let resources = app.path().resource_dir()?;
            let paths = Paths {
                data,
                python: resources.join("python"),
            };
            secret::cleanup_stale_runtime_files(&paths);
            let tex_choice = Settings::load(&paths).tex_choice();
            let origin: HarnessOrigin = Arc::new(RwLock::new(None));
            app.manage(Launcher {
                harness: Arc::new(Harness::new(paths.clone())),
                paths: paths.clone(),
                origin: Arc::clone(&origin),
                path_env: Arc::new(OnceLock::new()),
                phase: Mutex::new(Phase::Idle),
                failure: Mutex::new(None),
                last_offline: AtomicBool::new(false),
                connection_cancel: Mutex::new(None),
                session_accounts: Mutex::new(HashMap::new()),
                compatible: Mutex::new(compatible::Connections::default()),
                tex: Arc::new(tex::Progress::new(tex::status(&paths, tex_choice))),
                lab: Arc::new(Mutex::new(lab::Status::Checking)),
                update: Mutex::new(None),
                _profile_lock: profile_lock,
            });
            // Resume setup only for profiles with explicit download permission.
            app.state::<Launcher>().prepare_tex(false);
            lab::spawn(paths.clone(), Arc::clone(&app.state::<Launcher>().lab));
            let handle = app.handle().clone();
            wait_for_termination(handle.clone());
            app.set_menu(menu(&handle)?)?;
            app.on_menu_event(|app, event| on_menu(app, event.id().as_ref()));

            let settings = Settings::load(&paths);
            let has_key = if settings.provider == Provider::Compatible {
                app.state::<Launcher>().compatible.lock().unwrap().active(&paths, &settings).is_ok()
            } else {
                secret::load_key(&paths, &settings, settings.provider).is_some()
            };
            let has_model = settings.provider != Provider::Mistral
                || settings
                    .mistral
                    .as_ref()
                    .and_then(AccountInfo::selected_model)
                    .is_some();
            let configured = settings.workspace.is_some() && !settings.legacy_tex();
            let autostart = configured && has_key && has_model;
            let first = if autostart {
                "starting"
            } else if configured {
                "access"
            } else {
                "setup"
            };
            let window = webview::build(
                &handle,
                "main",
                WebviewUrl::App(format!("index.html?view={first}").into()),
                origin,
            )
            .initialization_script(command_script)
            .initialization_script(format!(
                "if (window === window.top && location.origin.startsWith('http://127.0.0.1:') && location.pathname === '/') \
                 Object.defineProperty(window, 'squareDesktopBuild', {{value: {}}});",
                json!(desktop_build(&handle))
            ))
            .build()?;
            #[cfg(target_os = "linux")]
            {
                linux_download::install(&window)?;
                webview::reload_ended_page(&window)?;
            }
            window.on_window_event({
                let handle = handle.clone();
                move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        leave(&handle, "Quit", quit);
                    }
                }
            });
            if autostart {
                if let Err(message) = start_harness(&handle, false) {
                    show_failure(&handle, message);
                }
            }
            updates::start(&handle);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            command_card::chat_command,
            launcher_state,
            launcher_progress,
            choose_folder,
            start,
            restart,
            connect_openrouter,
            cancel_openrouter_connect,
            save_openrouter_key,
            save_mistral_key,
            compatible::discover_compatible,
            compatible::probe_compatible,
            compatible::save_compatible,
            compatible::forget_compatible,
            compatible::cancel_compatible,
            select_provider,
            refresh_openrouter_info,
            refresh_mistral_info,
            forget_openrouter,
            forget_mistral,
            set_tex_choice,
            install_tex_again,
            show_log,
            open_link,
            quit_app
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Square Harness launcher")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, code, .. } => {
                let launcher = app.state::<Launcher>();
                if code.is_none() && !matches!(*launcher.phase.lock().unwrap(), Phase::Exiting) {
                    api.prevent_exit();
                    leave(app, "Quit", quit);
                }
            }
            RunEvent::Exit => {
                command_card::shutdown(app);
                // Last resort: never leave the harness running behind the app.
                let launcher = app.state::<Launcher>();
                launcher.cancel_connection();
                launcher.tex.cancel.store(true, Ordering::SeqCst);
                let phase = std::mem::replace(&mut *launcher.phase.lock().unwrap(), Phase::Exiting);
                match phase {
                    Phase::Active(running)
                    | Phase::Pausing(running, _)
                    | Phase::Quitting(running) => {
                        running.request_stop();
                        running.wait();
                    }
                    _ => {}
                }
                secret::cleanup_stale_runtime_files(&launcher.paths);
                // Quit from the Dock ends here directly.
                updates::install_last(app);
            }
            _ => {}
        });
}
