// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//! Square Harness desktop launcher: starts the bundled harness and shows its interface.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod harness;
mod logfile;
mod mint;
mod settings;
mod shellpath;
mod webview;

use harness::{Event, Harness, Launch};
use serde_json::{json, Value};
use settings::{Access, Paths, Provider, Settings};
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
            quit(&app);
        }
    });
}

struct Launcher {
    paths: Paths,
    harness: Arc<Harness>,
    origin: HarnessOrigin,
    path_env: OnceLock<String>,
    /// Why the last start or session ended, shown on the error page.
    failure: Mutex<Option<String>>,
    /// Set once quitting has begun, so a second close or Cmd+Q does not start it again.
    quitting: AtomicBool,
    /// Set when the harness has been stopped for quitting, so the final exit is allowed.
    stopped_for_exit: AtomicBool,
}

impl Launcher {
    fn path_env(&self) -> String {
        self.path_env.get_or_init(shellpath::resolve).clone()
    }

    fn ssl_cert_file(&self, settings: &Settings) -> Option<PathBuf> {
        if let Some(file) = &settings.ca_file {
            return Some(file.clone());
        }
        let inherited = std::env::var_os("SSL_CERT_FILE").is_some() || std::env::var_os("SSL_CERT_DIR").is_some();
        let certifi = self.paths.certifi();
        (!inherited && certifi.is_file()).then_some(certifi)
    }
}

fn show(app: &AppHandle<Wry>, view: &str) {
    if let Some(window) = main_window(app) {
        let _ = window.navigate(launcher_page(view));
    }
}

/// Start the harness on the saved workspace and show its interface when it is ready.
fn start_harness(app: &AppHandle<Wry>) {
    let launcher = app.state::<Launcher>();
    let settings = Settings::load(&launcher.paths);
    let workspace = settings.workspace_or_default();
    *launcher.failure.lock().unwrap() = None;
    *launcher.origin.write().unwrap() = None;
    show(app, "starting");
    let launch = Launch {
        provider: settings.provider,
        workspace,
        path_env: launcher.path_env(),
        ssl_cert_file: launcher.ssl_cert_file(&settings),
    };
    let handle = app.clone();
    let notify: Arc<dyn Fn(Event) + Send + Sync> = Arc::new(move |event| {
        let launcher = handle.state::<Launcher>();
        if launcher.quitting.load(Ordering::SeqCst) {
            return;
        }
        match event {
            Event::Ready(url) => {
                *launcher.origin.write().unwrap() = Some(url.origin());
                if let Some(window) = main_window(&handle) {
                    let _ = window.navigate(url);
                }
            }
            Event::Exited { code } => {
                *launcher.failure.lock().unwrap() = Some(match code {
                    Some(code) => format!("The harness stopped unexpectedly (exit code {code})."),
                    None => "The harness stopped unexpectedly.".into(),
                });
                *launcher.origin.write().unwrap() = None;
                show(&handle, "crashed");
            }
            Event::Failed(message) => {
                *launcher.failure.lock().unwrap() = Some(message);
                *launcher.origin.write().unwrap() = None;
                show(&handle, "crashed");
            }
        }
    });
    launcher.harness.start(launch, notify);
}

/// Pause running work, stop the harness, then show a launcher page. Runs in the background.
fn stop_then_show(app: &AppHandle<Wry>, view: &'static str) {
    let launcher = app.state::<Launcher>();
    if !launcher.harness.is_running() {
        show(app, view);
        return;
    }
    show(app, "pausing");
    let handle = app.clone();
    std::thread::spawn(move || {
        let launcher = handle.state::<Launcher>();
        launcher.harness.stop();
        *launcher.origin.write().unwrap() = None;
        show(&handle, view);
    });
}

fn quit(app: &AppHandle<Wry>) {
    let launcher = app.state::<Launcher>();
    if launcher.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    if !launcher.harness.is_running() {
        launcher.stopped_for_exit.store(true, Ordering::SeqCst);
        app.exit(0);
        return;
    }
    show(app, "pausing");
    let handle = app.clone();
    std::thread::spawn(move || {
        let launcher = handle.state::<Launcher>();
        launcher.harness.stop();
        launcher.stopped_for_exit.store(true, Ordering::SeqCst);
        handle.exit(0);
    });
}

// ---- Commands for the bundled launcher pages (the harness origin has no IPC) ----

#[tauri::command]
fn launcher_state(launcher: State<Launcher>) -> Value {
    let settings = Settings::load(&launcher.paths);
    let workspace = settings.workspace_or_default();
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "workspace": workspace,
        "workspace_chosen": settings.workspace.is_some(),
        "folder_warning": settings::folder_warning(&workspace),
        "ca_file": settings.ca_file,
        "provider": settings.provider,
        "access": settings.access(&launcher.paths),
        "token": settings.token,
        "bundled_model": settings::BUNDLED_MODEL,
        "running": launcher.harness.is_running(),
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
        .set_directory(settings.workspace_or_default().parent().unwrap_or(&settings::home()))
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
        let picked = app.dialog().file().set_title("Choose a CA certificate file (PEM)").blocking_pick_file();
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
    let launcher = app.state::<Launcher>();
    let mut settings = Settings::load(&launcher.paths);
    if settings.workspace.is_none() {
        settings.workspace = Some(Settings::default_workspace());
        settings.save(&launcher.paths).map_err(|e| format!("Cannot save the settings: {e}"))?;
    }
    start_harness(&app);
    Ok(())
}

/// Create the scoped DeepInfra token from the account key typed on the access page, then start.
#[tauri::command]
async fn mint_access(app: AppHandle<Wry>, key: String, key_name: String, limit: f64, days: u32) -> Result<Value, String> {
    let launcher = app.state::<Launcher>();
    if launcher.harness.is_running() {
        return Err("Square Harness is still running; wait for it to pause and try again.".into());
    }
    let mut settings = Settings::load(&launcher.paths);
    let ssl = launcher.ssl_cert_file(&settings);
    let path_env = launcher.path_env();
    let paths = launcher.paths.clone();
    let minted = tauri::async_runtime::spawn_blocking(move || mint::mint(&paths, &path_env, ssl, key, &key_name, limit, days))
        .await
        .map_err(|e| e.to_string())??;
    settings.provider = Provider::Deepinfra;
    settings.token = Some(settings::TokenInfo { model: minted.model, expires_at: Some(minted.expires_at) });
    if settings.workspace.is_none() {
        settings.workspace = Some(Settings::default_workspace());
    }
    settings.save(&launcher.paths).map_err(|e| format!("The token was saved, but the settings could not be: {e}"))?;
    Ok(json!({ "expires_at": minted.expires_at }))
}

/// Check the OpenRouter key typed on the access page with OpenRouter, and save it. A key without
/// a credit limit or an expiry is saved only with `confirm` (the page asks the user first).
#[tauri::command]
async fn save_openrouter_key(app: AppHandle<Wry>, key: String, confirm: bool) -> Result<Value, String> {
    let launcher = app.state::<Launcher>();
    if launcher.harness.is_running() {
        return Err("Square Harness is still running; wait for it to pause and try again.".into());
    }
    let mut settings = Settings::load(&launcher.paths);
    let ssl = launcher.ssl_cert_file(&settings);
    let path_env = launcher.path_env();
    let paths = launcher.paths.clone();
    let checked = tauri::async_runtime::spawn_blocking(move || mint::save_openrouter(&paths, &path_env, ssl, key, confirm))
        .await
        .map_err(|e| e.to_string())??;
    let expires_at = match checked {
        mint::OpenRouterKey::NeedsConfirmation(warnings) => return Ok(json!({ "saved": false, "warnings": warnings })),
        mint::OpenRouterKey::Saved { expires_at } => expires_at,
    };
    settings.provider = Provider::Openrouter;
    settings.token = Some(settings::TokenInfo { model: settings::BUNDLED_MODEL.into(), expires_at });
    if settings.workspace.is_none() {
        settings.workspace = Some(Settings::default_workspace());
    }
    settings.save(&launcher.paths).map_err(|e| format!("The key was saved, but the settings could not be: {e}"))?;
    Ok(json!({ "saved": true, "expires_at": expires_at }))
}

#[tauri::command]
fn show_log(app: AppHandle<Wry>) -> Result<(), String> {
    let launcher = app.state::<Launcher>();
    let path = launcher.harness.log.path().clone();
    if !path.is_file() {
        return Err("No log has been written yet.".into());
    }
    app.opener().reveal_item_in_dir(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_link(app: AppHandle<Wry>, url: String) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|e| e.to_string())?;
    if parsed.scheme() != "https" {
        return Err("Only https links can be opened.".into());
    }
    app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|e| e.to_string())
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
        .item(&MenuItemBuilder::with_id("renew", "Renew API Access…").build(app)?)
        .item(&MenuItemBuilder::with_id("forget", "Forget API Access").build(app)?)
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id("show_log", "Show Log").build(app)?)
        .item(&MenuItemBuilder::with_id("releases", "Releases and Updates").build(app)?)
        .item(&MenuItemBuilder::with_id("licences", "Licences").build(app)?)
        .build()?;
    menu.append(&workspace)?;
    Ok(menu)
}

fn on_menu(app: &AppHandle<Wry>, id: &str) {
    match id {
        "change_folder" => stop_then_show(app, "setup"),
        "renew" => stop_then_show(app, "access"),
        "forget" => {
            let launcher = app.state::<Launcher>();
            for provider in settings::PROVIDERS {
                let _ = std::fs::remove_file(launcher.paths.credential(provider));
            }
            let mut settings = Settings::load(&launcher.paths);
            settings.token = None;
            let _ = settings.save(&launcher.paths);
            app.dialog()
                .message("The saved API access was deleted from this computer. To cancel it for good, delete the key (or, for DeepInfra, delete or rotate the account key) in your provider's dashboard.")
                .kind(MessageDialogKind::Info)
                .title("API access forgotten")
                .show(|_| {});
            stop_then_show(app, "setup");
        }
        "show_log" => {
            let _ = show_log(app.clone());
        }
        "releases" => {
            let _ = app.opener().open_url(RELEASES, None::<&str>);
        }
        "licences" => {
            if let Ok(resources) = app.path().resource_dir() {
                let _ = app.opener().reveal_item_in_dir(resources.join("legal").join("README.txt"));
            }
        }
        _ => {}
    }
}

fn main() {
    block_termination_signals();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = main_window(app) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            settings::private_dir(&data)?;
            let resources = app.path().resource_dir()?;
            let paths = Paths { data, python: resources.join("python"), helper: resources.join("helper") };
            let origin: HarnessOrigin = Arc::new(RwLock::new(None));
            app.manage(Launcher {
                harness: Arc::new(Harness::new(paths.clone())),
                paths: paths.clone(),
                origin: Arc::clone(&origin),
                path_env: OnceLock::new(),
                failure: Mutex::new(None),
                quitting: AtomicBool::new(false),
                stopped_for_exit: AtomicBool::new(false),
            });
            let handle = app.handle().clone();
            wait_for_termination(handle.clone());
            app.set_menu(menu(&handle)?)?;
            app.on_menu_event(|app, event| on_menu(app, event.id().as_ref()));

            let settings = Settings::load(&paths);
            let access = settings.access(&paths);
            let autostart = settings.workspace.is_some() && matches!(access, Access::Ok | Access::Expiring);
            let first = if autostart { "starting" } else if settings.workspace.is_some() { "access" } else { "setup" };
            let window = webview::build(&handle, "main", WebviewUrl::App(format!("index.html?view={first}").into()), origin).build()?;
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
                // Resolve PATH off the main thread: the login shell may take up to its timeout.
                let handle = handle.clone();
                std::thread::spawn(move || {
                    let _ = handle.state::<Launcher>().path_env();
                    start_harness(&handle);
                });
            }
            if access == Access::Expiring {
                if let Some(expires_at) = settings.token.as_ref().and_then(|token| token.expires_at) {
                    let days = expires_at.saturating_sub(settings::now()) / 86_400;
                    let provider = settings.provider.display();
                    app.dialog()
                        .message(format!("Your {provider} access for Square Harness expires in {days} day(s). Renew it from Workspace → Renew API Access…"))
                        .title("API access expires soon")
                        .show(|_| {});
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            launcher_state, choose_folder, choose_ca_file, start, mint_access, save_openrouter_key, show_log, open_link,
            quit_app
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Square Harness launcher")
        .run(|app, event| match event {
            RunEvent::ExitRequested { api, code, .. } => {
                let launcher = app.state::<Launcher>();
                if code.is_none() && !launcher.stopped_for_exit.load(Ordering::SeqCst) {
                    api.prevent_exit();
                    quit(app);
                }
            }
            RunEvent::Exit => {
                // Last resort: never leave the harness running behind the app.
                app.state::<Launcher>().harness.stop();
            }
            _ => {}
        });
}
