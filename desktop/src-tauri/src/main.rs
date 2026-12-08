// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//! Square Harness desktop launcher: starts the bundled harness and shows its interface.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod contract;
mod harness;
mod lab;
#[cfg(target_os = "linux")]
mod linux_download;
mod logfile;
mod openrouter;
mod secret;
mod selftest;
mod settings;
mod shellpath;
mod tex;
mod updates;
mod webview;

use harness::{Event, Harness, Launch, Running};
use serde_json::{json, Value};
use settings::{Access, OpenRouterInfo, Paths, Settings};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use tauri::menu::{Menu, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewUrl, WindowEvent, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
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
    oauth_cancel: Mutex<Option<Arc<AtomicBool>>>,
    tex: Arc<tex::Progress>,
    lab: Arc<Mutex<lab::Status>>,
    update: Mutex<Option<updates::Pending>>,
    _profile_lock: std::fs::File,
}

impl Launcher {
    fn path_env(&self) -> String {
        self.path_env.get_or_init(shellpath::resolve).clone()
    }

    fn ssl_cert_file(&self, settings: &Settings) -> Option<PathBuf> {
        if let Some(file) = &settings.ca_file {
            return Some(file.clone());
        }
        let inherited = std::env::var_os("SSL_CERT_FILE").is_some()
            || std::env::var_os("SSL_CERT_DIR").is_some();
        let certifi = self.paths.certifi();
        (!inherited && certifi.is_file()).then_some(certifi)
    }

    /// Trust roots for downloads made by the launcher itself (TinyTeX): the CA setting, an
    /// inherited SSL_CERT_FILE, else the bundled certifi file.
    fn trust_file(&self, settings: &Settings) -> Option<PathBuf> {
        self.ssl_cert_file(settings)
            .or_else(|| std::env::var_os("SSL_CERT_FILE").map(PathBuf::from))
            .or_else(|| self.paths.certifi().is_file().then(|| self.paths.certifi()))
    }

    /// Prepare the app's TinyTeX in the background unless it is current or the user chose system LaTeX.
    fn prepare_tex(&self, force: bool) {
        let settings = Settings::load(&self.paths);
        if settings.tex != tex::Choice::Managed || (!force && tex::current(&self.paths)) {
            return;
        }
        tex::spawn(
            tex::Inputs {
                paths: self.paths.clone(),
                trust: self.trust_file(&settings),
                path_env: Arc::clone(&self.path_env),
                log: Arc::clone(&self.harness.log),
            },
            Arc::clone(&self.tex),
        );
    }

    fn tex_status(&self) -> tex::Status {
        let settings = Settings::load(&self.paths);
        if settings.tex == tex::Choice::System {
            return tex::Status::System;
        }
        let current = self.tex.status.lock().unwrap().clone();
        match current {
            tex::Status::Preparing { .. } | tex::Status::Failed { .. } => current,
            _ => tex::status(&self.paths, tex::Choice::Managed),
        }
    }

    fn cancel_pending_oauth(&self) {
        if let Some(flag) = self.oauth_cancel.lock().unwrap().take() {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

fn show(app: &AppHandle<Wry>, view: &str) {
    if let Some(window) = main_window(app) {
        let _ = window.navigate(launcher_page(view));
    }
}

/// Claim a launch before yielding to the GUI loop. A repeated request is harmless
/// during startup, while the harness runs, and while it settles a stop.
fn start_harness(app: &AppHandle<Wry>, remember_workspace: bool) -> Result<(), String> {
    let launcher = app.state::<Launcher>();
    let mut phase = launcher.phase.lock().unwrap();
    if !matches!(*phase, Phase::Idle) {
        return Ok(());
    }

    let mut settings = Settings::load(&launcher.paths);
    let workspace = settings.workspace_or_default();
    if remember_workspace && settings.workspace.is_none() {
        settings.workspace = Some(workspace.clone());
        settings
            .save(&launcher.paths)
            .map_err(|error| format!("Cannot save the settings: {error}"))?;
    }
    let api_key = secret::load_key(&launcher.paths).map(|(key, _)| key);
    let launch = Launch {
        workspace,
        path_env: Arc::clone(&launcher.path_env),
        ssl_cert_file: launcher.ssl_cert_file(&settings),
        api_key,
        port: None,
        tex_bin: match settings.tex {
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
    let launcher = app.state::<Launcher>();
    launcher.cancel_pending_oauth();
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

fn quit(app: &AppHandle<Wry>) {
    let launcher = app.state::<Launcher>();
    launcher.cancel_pending_oauth();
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

fn persist_openrouter(
    paths: &Paths,
    key: &str,
    mut info: OpenRouterInfo,
) -> Result<OpenRouterInfo, String> {
    let storage = secret::store_key(paths, key)?;
    info.storage = Some(storage);
    let mut settings = Settings::load(paths);
    settings.openrouter = Some(info.clone());
    if settings.workspace.is_none() {
        settings.workspace = Some(Settings::default_workspace());
    }
    settings
        .save(paths)
        .map_err(|e| format!("The key was saved, but the settings could not be: {e}"))?;
    Ok(info)
}

fn format_credit_summary(info: &OpenRouterInfo) -> String {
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

// ---- Commands for the bundled launcher pages (the harness origin has no IPC) ----

#[tauri::command]
fn launcher_state(launcher: State<Launcher>) -> Value {
    let settings = Settings::load(&launcher.paths);
    let workspace = settings.workspace_or_default();
    let stored = secret::load_key(&launcher.paths);
    let access = if stored.is_some() {
        Access::Connected
    } else {
        Access::None
    };
    let mut openrouter = settings.openrouter;
    if let (Some(ref mut info), Some((_, storage))) = (&mut openrouter, &stored) {
        info.storage = Some(*storage);
    }
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "workspace": workspace,
        "workspace_chosen": settings.workspace.is_some(),
        "folder_warning": settings::folder_warning(&workspace),
        "ca_file": settings.ca_file,
        "access": access,
        "openrouter": openrouter,
        "running": !matches!(*launcher.phase.lock().unwrap(), Phase::Idle),
        "tex": launcher.tex_status(),
        "tex_choice": settings.tex,
        "lab": *launcher.lab.lock().unwrap(),
        "failure": *launcher.failure.lock().unwrap(),
        "log_tail": launcher.harness.log.tail(),
    })
}

#[tauri::command]
async fn choose_folder(app: AppHandle<Wry>) -> Option<Value> {
    let launcher = app.state::<Launcher>();
    let mut settings = Settings::load(&launcher.paths);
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
    settings.workspace = Some(path.clone());
    settings.save(&launcher.paths).ok()?;
    Some(json!({ "workspace": path, "folder_warning": settings::folder_warning(&path) }))
}

#[tauri::command]
async fn choose_ca_file(app: AppHandle<Wry>, clear: bool) -> Result<Option<PathBuf>, String> {
    let launcher = app.state::<Launcher>();
    let mut settings = Settings::load(&launcher.paths);
    settings.ca_file = if clear {
        None
    } else {
        let picked = app
            .dialog()
            .file()
            .set_title("Choose a CA certificate file (PEM)")
            .blocking_pick_file();
        match picked.and_then(|p| p.into_path().ok()) {
            Some(path) => Some(path),
            None => return Ok(settings.ca_file),
        }
    };
    settings.save(&launcher.paths).map_err(|e| e.to_string())?;
    Ok(settings.ca_file)
}

#[tauri::command]
fn start(app: AppHandle<Wry>) -> Result<(), String> {
    start_harness(&app, true)
}

/// Bind a loopback callback listener, launch the system browser to OpenRouter PKCE auth,
/// exchange the one-use code over HTTPS, and save the key only after validation succeeds.
#[tauri::command]
async fn connect_openrouter(
    app: AppHandle<Wry>,
    limit: Option<f64>,
    expiration: Option<String>,
) -> Result<OpenRouterInfo, String> {
    let launcher = app.state::<Launcher>();
    if !matches!(*launcher.phase.lock().unwrap(), Phase::Idle) {
        return Err("Square Harness is still running; wait for it to pause and try again.".into());
    }
    launcher.cancel_pending_oauth();
    let prepared = openrouter::prepare_oauth(limit, expiration.as_deref())?;
    let cancel = Arc::new(AtomicBool::new(false));
    *launcher.oauth_cancel.lock().unwrap() = Some(Arc::clone(&cancel));

    app.opener()
        .open_url(prepared.auth_url.as_str(), None::<&str>)
        .map_err(|e| {
            launcher.cancel_pending_oauth();
            format!("Could not open the browser for OpenRouter sign-in: {e}")
        })?;

    let settings = Settings::load(&launcher.paths);
    let ssl = launcher.ssl_cert_file(&settings);
    let path_env = launcher.path_env();
    let paths = launcher.paths.clone();
    let cancel_bg = Arc::clone(&cancel);

    let result = tauri::async_runtime::spawn_blocking(move || {
        let code = openrouter::wait_for_callback(
            prepared.listener,
            &prepared.pkce.state,
            &cancel_bg,
            openrouter::OAUTH_TIMEOUT,
        )
        .map_err(|e| e.to_string())?;
        let (key, info) =
            openrouter::exchange_code(&paths, &path_env, ssl, &code, &prepared.pkce.verifier)?;
        persist_openrouter(&paths, &key, info)
    })
    .await
    .map_err(|e| e.to_string())?;

    launcher.cancel_pending_oauth();
    result
}

#[tauri::command]
fn cancel_openrouter_connect(launcher: State<Launcher>) {
    launcher.cancel_pending_oauth();
}

/// Paste-and-validate fallback: validates with OpenRouter before replacing any prior key.
#[tauri::command]
async fn save_openrouter_key(app: AppHandle<Wry>, key: String) -> Result<OpenRouterInfo, String> {
    let launcher = app.state::<Launcher>();
    if !matches!(*launcher.phase.lock().unwrap(), Phase::Idle) {
        return Err("Square Harness is still running; wait for it to pause and try again.".into());
    }
    let settings = Settings::load(&launcher.paths);
    let ssl = launcher.ssl_cert_file(&settings);
    let path_env = launcher.path_env();
    let paths = launcher.paths.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let info = openrouter::validate_key(&paths, &path_env, ssl, &key)?;
        persist_openrouter(&paths, &key, info)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn refresh_openrouter_info(app: AppHandle<Wry>) -> Result<OpenRouterInfo, String> {
    let launcher = app.state::<Launcher>();
    let Some((key, storage)) = secret::load_key(&launcher.paths) else {
        return Err("OpenRouter is not connected on this computer.".into());
    };
    let settings = Settings::load(&launcher.paths);
    let ssl = launcher.ssl_cert_file(&settings);
    let path_env = launcher.path_env();
    let paths = launcher.paths.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut info = openrouter::validate_key(&paths, &path_env, ssl, &key)?;
        info.storage = Some(storage);
        let mut current = Settings::load(&paths);
        current.openrouter = Some(info.clone());
        let _ = current.save(&paths);
        Ok(info)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn forget_openrouter(launcher: State<Launcher>) {
    secret::delete_key(&launcher.paths);
    let mut settings = Settings::load(&launcher.paths);
    settings.openrouter = None;
    let _ = settings.save(&launcher.paths);
}

/// Use the app's TinyTeX (prepared now if needed) or the LaTeX already installed on the computer.
/// The harness picks the change up at its next start.
#[tauri::command]
fn set_tex_choice(launcher: State<Launcher>, choice: tex::Choice) -> Result<tex::Status, String> {
    let mut settings = Settings::load(&launcher.paths);
    settings.tex = choice;
    settings.save(&launcher.paths).map_err(|e| e.to_string())?;
    launcher.prepare_tex(false);
    Ok(launcher.tex_status())
}

#[tauri::command]
fn install_tex_again(launcher: State<Launcher>) -> tex::Status {
    launcher.prepare_tex(true);
    launcher.tex_status()
}

fn describe_tex(status: &tex::Status) -> String {
    match status {
        tex::Status::System => "Square Harness uses the LaTeX already installed on this computer (set in Settings).".into(),
        tex::Status::Missing => "LaTeX is not prepared yet. Choose Install LaTeX Again to prepare it.".into(),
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
    let workspace = SubmenuBuilder::new(app, "Workspace")
        .item(&MenuItemBuilder::with_id("change_folder", "Change Folder…").build(app)?)
        .item(&MenuItemBuilder::with_id("reconnect", "Connect / Reconnect OpenRouter…").build(app)?)
        .item(&MenuItemBuilder::with_id("credit", "Show Credit and Usage").build(app)?)
        .item(&MenuItemBuilder::with_id("forget", "Forget OpenRouter Access").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id("tex_status", "LaTeX Status").build(app)?)
        .item(&MenuItemBuilder::with_id("tex_again", "Install LaTeX Again").build(app)?)
        .item(&MenuItemBuilder::with_id("lab_status", "Python Lab Status").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id("show_log", "Show Log").build(app)?)
        .item(&MenuItemBuilder::with_id("check_updates", "Check for Updates…").build(app)?)
        .item(&MenuItemBuilder::with_id("releases", "Releases").build(app)?)
        .item(&MenuItemBuilder::with_id("licences", "Licences").build(app)?)
        .build()?;
    menu.append(&workspace)?;
    Ok(menu)
}

fn on_menu(app: &AppHandle<Wry>, id: &str) {
    match id {
        "change_folder" => stop_then_show(app, "setup"),
        "reconnect" => stop_then_show(app, "access"),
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
        "forget" => {
            let launcher = app.state::<Launcher>();
            secret::delete_key(&launcher.paths);
            let mut settings = Settings::load(&launcher.paths);
            settings.openrouter = None;
            let _ = settings.save(&launcher.paths);
            app.dialog()
                .message("The saved OpenRouter key was removed from this computer. To revoke the key itself, delete it at openrouter.ai/settings/keys.")
                .kind(MessageDialogKind::Info)
                .title("OpenRouter access forgotten")
                .show(|_| {});
            stop_then_show(app, "access");
        }
        "tex_status" | "tex_again" => {
            let launcher = app.state::<Launcher>();
            if id == "tex_again" {
                launcher.prepare_tex(true);
            }
            app.dialog()
                .message(describe_tex(&launcher.tex_status()))
                .kind(MessageDialogKind::Info)
                .title("LaTeX")
                .show(|_| {});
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
        "check_updates" => updates::check(app),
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
            let data = app.path().app_data_dir()?;
            settings::private_dir(&data)?;
            let profile_lock = settings::lock_profile(&data)?;
            let resources = app.path().resource_dir()?;
            let paths = Paths {
                data,
                python: resources.join("python"),
            };
            secret::cleanup_stale_runtime_files(&paths);
            let tex_choice = Settings::load(&paths).tex;
            let origin: HarnessOrigin = Arc::new(RwLock::new(None));
            app.manage(Launcher {
                harness: Arc::new(Harness::new(paths.clone())),
                paths: paths.clone(),
                origin: Arc::clone(&origin),
                path_env: Arc::new(OnceLock::new()),
                phase: Mutex::new(Phase::Idle),
                failure: Mutex::new(None),
                oauth_cancel: Mutex::new(None),
                tex: Arc::new(tex::Progress::new(tex::status(&paths, tex_choice))),
                lab: Arc::new(Mutex::new(lab::Status::Checking)),
                update: Mutex::new(None),
                _profile_lock: profile_lock,
            });
            // LaTeX is prepared in the background; the interface opens meanwhile.
            app.state::<Launcher>().prepare_tex(false);
            lab::spawn(paths.clone(), Arc::clone(&app.state::<Launcher>().lab));
            let handle = app.handle().clone();
            wait_for_termination(handle.clone());
            app.set_menu(menu(&handle)?)?;
            app.on_menu_event(|app, event| on_menu(app, event.id().as_ref()));

            let settings = Settings::load(&paths);
            let has_key = secret::load_key(&paths).is_some();
            let autostart = settings.workspace.is_some() && has_key;
            let first = if autostart {
                "starting"
            } else if settings.workspace.is_some() {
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
            .build()?;
            #[cfg(target_os = "linux")]
            linux_download::install(&window)?;
            window.on_window_event({
                let handle = handle.clone();
                move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        quit(&handle);
                    }
                }
            });
            if autostart {
                if let Err(message) = start_harness(&handle, false) {
                    show_failure(&handle, message);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            launcher_state,
            choose_folder,
            choose_ca_file,
            start,
            connect_openrouter,
            cancel_openrouter_connect,
            save_openrouter_key,
            refresh_openrouter_info,
            forget_openrouter,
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
                    quit(app);
                }
            }
            RunEvent::Exit => {
                // Last resort: never leave the harness running behind the app.
                let launcher = app.state::<Launcher>();
                launcher.cancel_pending_oauth();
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
            }
            _ => {}
        });
}
