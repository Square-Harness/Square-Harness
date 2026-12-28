// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Signed updates of the app itself (Tauri's updater): the AppImage on Linux and the app bundle
//! on macOS. The feed is a file on the project's website, so a GitHub release without desktop
//! packages changes nothing here. A build without the public key (development and test builds)
//! never contacts it. A copy that cannot replace itself learns about new versions and says how to
//! install them.
//!
//! The app looks for a new version at most once a day and asks before it downloads or restarts.
//! The new version is downloaded and its signature checked while work goes on. It is installed
//! when the user quits, or at once if the user agrees to what a restart interrupts. The
//! workspace, settings, saved key and LaTeX live outside the app and are kept.

use crate::{command_card, settings, webview::main_window, Launcher};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{CheckMenuItem, MenuItem};
#[cfg(target_os = "linux")]
use tauri::utils::{config::BundleType, platform::bundle_type};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogBuilder, MessageDialogButtons, MessageDialogKind,
};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};

/// On GitHub, apart from the feed: the app opens no page that whoever controls the website could
/// have changed.
const RELEASES: &str = "https://github.com/Square-Harness/Square-Harness/releases";
const DAY: u64 = 24 * 60 * 60;

pub struct Pending {
    update: Update,
    bytes: Vec<u8>,
    restart: bool,
}

/// The two menu items that show the state of updates.
pub struct Items {
    pub check: MenuItem<Wry>,
    pub automatic: CheckMenuItem<Wry>,
    pub downloading: AtomicBool,
    /// The background check and a click on the menu can save `State` at the same time.
    pub saved: Mutex<()>,
}

/// Kept apart from `settings.json`, which other threads rewrite.
#[derive(Deserialize, Serialize)]
#[serde(default)]
struct State {
    automatic: bool,
    checked_at: u64,
    /// The newer version that the last check found.
    found: Option<String>,
    /// The last version that a check announced on its own. The menu still offers it.
    announced: Option<String>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            automatic: true,
            checked_at: 0,
            found: None,
            announced: None,
        }
    }
}

fn state_file(app: &AppHandle<Wry>) -> PathBuf {
    app.state::<Launcher>().paths.data.join("updates.json")
}

fn load(app: &AppHandle<Wry>) -> State {
    std::fs::read(state_file(app))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn change(app: &AppHandle<Wry>, edit: impl FnOnce(&mut State)) {
    let items = app.state::<Items>();
    let _lock = items.saved.lock().unwrap();
    let mut state = load(app);
    edit(&mut state);
    let bytes = serde_json::to_vec_pretty(&state).expect("the state serialises");
    let _ = settings::write_private(&state_file(app), &bytes);
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |t| t.as_secs())
}

fn config(app: &AppHandle<Wry>, name: &str) -> Value {
    let plugins = &app.config().plugins.0;
    plugins
        .get("updater")
        .map_or(Value::Null, |u| u[name].clone())
}

fn has_key(app: &AppHandle<Wry>) -> bool {
    config(app, "pubkey")
        .as_str()
        .is_some_and(|key| !key.trim().is_empty())
}

fn writable(path: &Path) -> bool {
    let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes());
    path.is_ok_and(|path| unsafe { libc::access(path.as_ptr(), libc::W_OK) } == 0)
}

/// Why this copy cannot replace itself, and what to do instead.
fn fixed_copy() -> Option<&'static str> {
    #[cfg(target_os = "macos")]
    {
        // An app opened from the disk image, or from the read-only copy that macOS makes of a
        // downloaded app until it is moved.
        let exe = std::env::current_exe().ok()?;
        let path = std::ffi::CString::new(exe.into_os_string().into_encoded_bytes()).ok()?;
        let mut info: libc::statfs = unsafe { std::mem::zeroed() };
        let known = unsafe { libc::statfs(path.as_ptr(), &mut info) } == 0;
        (known && info.f_flags & libc::MNT_RDONLY as u32 != 0).then_some(
            "This copy runs from a read-only location. Quit, move Square Harness to your \
             Applications folder, open it from there and check again.",
        )
    }
    #[cfg(target_os = "linux")]
    {
        // Not from APPIMAGE alone: a program started by another AppImage inherits that variable.
        if bundle_type() != Some(BundleType::AppImage) {
            return Some(
                "This copy was installed from the .deb package. Download the new package and \
                 install it with: sudo apt install ./<file>.deb",
            );
        }
        // Unpacked, there is no such file to replace.
        let image = std::env::var_os("APPIMAGE").map(PathBuf::from);
        let folder = image.as_deref().and_then(Path::parent);
        (!folder.is_some_and(writable)).then_some(
            "Square Harness cannot replace this AppImage. Move the file to a folder of your own \
             and check again, or download the new version.",
        )
    }
}

/// A dialog on the app's own window. Without a window, macOS shows it above every other app.
fn dialog(app: &AppHandle<Wry>, title: &str, message: String) -> MessageDialogBuilder<Wry> {
    let dialog = app.dialog().message(message).title(title);
    match main_window(app) {
        Some(window) => dialog.parent(&window),
        None => dialog,
    }
}

fn tell(app: &AppHandle<Wry>, title: &str, message: String, kind: MessageDialogKind) {
    dialog(app, title, message).kind(kind).show(|_| {});
}

/// `version`: the one to show, or all of them.
fn offer_page(app: &AppHandle<Wry>, title: &str, message: String, version: Option<&str>) {
    let page = match version {
        Some(version) => format!("{RELEASES}/tag/desktop-v{version}"),
        None => RELEASES.into(),
    };
    let handle = app.clone();
    dialog(app, title, message)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Open Release Page".into(),
            "Later".into(),
        ))
        .show(move |open| {
            if open {
                use tauri_plugin_opener::OpenerExt;
                let _ = handle.opener().open_url(page, None::<&str>);
            }
        });
}

fn updater(app: &AppHandle<Wry>) -> tauri_plugin_updater::Result<Updater> {
    let builder = app
        .updater_builder()
        .timeout(Duration::from_secs(30))
        // The package can take long on a slow line. Only give up when nothing arrives.
        .configure_client(|client| {
            client
                .connect_timeout(Duration::from_secs(30))
                .read_timeout(Duration::from_secs(60))
        });
    // The feed has no entry for the .deb, which the user installs. Its version is the same.
    #[cfg(target_os = "linux")]
    let builder = builder.target("linux-x86_64-appimage");
    builder.build()
}

async fn find(app: &AppHandle<Wry>) -> tauri_plugin_updater::Result<Option<Update>> {
    let found = updater(app)?.check().await?;
    let label = match &found {
        Some(update) => format!("Update to {}…", update.version),
        None => "Check for Updates…".into(),
    };
    let _ = app.state::<Items>().check.set_text(label);
    let version = found.as_ref().map(|update| update.version.clone());
    change(app, |state| {
        state.checked_at = now();
        state.found = version;
    });
    Ok(found)
}

/// A new version is downloading, or is ready to install.
fn busy(app: &AppHandle<Wry>) -> bool {
    app.state::<Items>().downloading.load(Ordering::Relaxed)
        || app.state::<Launcher>().update.lock().unwrap().is_some()
}

/// The menu item.
pub fn check(app: &AppHandle<Wry>) {
    if app.state::<Launcher>().update.lock().unwrap().is_some() {
        ready(app);
        return;
    }
    if app.state::<Items>().downloading.load(Ordering::Relaxed) {
        let message = "The new version is downloading. Square Harness will ask before it restarts.";
        tell(app, "Updates", message.into(), MessageDialogKind::Info);
        return;
    }
    if !has_key(app) {
        let message =
            "This build does not look for updates. New versions are on the Releases page.";
        offer_page(app, "Updates", message.into(), None);
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        match find(&handle).await {
            Ok(None) => tell(
                &handle,
                "Updates",
                format!(
                    "Square Harness {} is the latest version.",
                    handle.package_info().version
                ),
                MessageDialogKind::Info,
            ),
            Ok(Some(update)) => ask(&handle, update),
            Err(e) => offer_page(
                &handle,
                "Updates",
                format!("Could not check for updates: {e}\n\nThis version still works. You can also look on the Releases page."),
                None,
            ),
        }
    });
}

/// Look for a new version once a day. Only a check at startup, before any work, opens a dialog,
/// and only once for each version. Later finds change the menu item, and the next startup checks
/// again to announce them.
pub fn start(app: &AppHandle<Wry>) {
    if !has_key(app) {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut startup = true;
        loop {
            let state = load(&handle);
            let untold = startup && state.found.is_some() && state.found != state.announced;
            if state.automatic
                && !busy(&handle)
                && (untold || now().abs_diff(state.checked_at) >= DAY)
            {
                // Without a network, stay silent and try again in an hour.
                if let Ok(Some(update)) = tauri::async_runtime::block_on(find(&handle)) {
                    let version = Some(update.version.clone());
                    if startup && state.announced != version {
                        change(&handle, |state| state.announced = version);
                        ask(&handle, update);
                    }
                }
            }
            startup = false;
            std::thread::sleep(Duration::from_secs(60 * 60));
        }
    });
}

pub fn is_automatic(app: &AppHandle<Wry>) -> bool {
    load(app).automatic
}

pub fn set_automatic(app: &AppHandle<Wry>) {
    let on = app.state::<Items>().automatic.is_checked().unwrap_or(true);
    change(app, |state| state.automatic = on);
}

fn ask(app: &AppHandle<Wry>, update: Update) {
    let handle = app.clone();
    let notes = update
        .body
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(|b| format!("\n\n{b}"))
        .unwrap_or_default();
    let message = format!(
        "Square Harness {} is available (you have {}).{notes}",
        update.version, update.current_version
    );
    if let Some(reason) = fixed_copy() {
        let message = format!("{message}\n\n{reason}");
        offer_page(app, "Update available", message, Some(&update.version));
        return;
    }
    let message = format!(
        "{message}\n\nDownload it now? You can keep working. It is installed when you quit, or \
         earlier if you choose to restart. Your workspace and settings stay as they are."
    );
    choose(
        app,
        "Update available",
        message,
        "Later",
        "Download",
        move || {
            tauri::async_runtime::spawn(download(handle, update));
        },
    );
}

/// Ask for an action. The safe choice comes first: the user may be typing when this opens, and
/// Return presses the first button. Only a click on the other one acts, never closing the dialog,
/// which the dialog plugin does not tell apart. So this uses each system's own dialog.
fn choose(
    app: &AppHandle<Wry>,
    title: &'static str,
    message: String,
    safe: &'static str,
    action: &'static str,
    act: impl FnOnce() + Send + 'static,
) {
    let handle = app.clone();
    #[cfg(target_os = "linux")]
    let _ = app.run_on_main_thread(move || {
        use gtk::prelude::*;
        let window = main_window(&handle).and_then(|window| window.gtk_window().ok());
        let dialog = gtk::MessageDialog::new(
            window.as_ref(),
            gtk::DialogFlags::empty(),
            gtk::MessageType::Info,
            gtk::ButtonsType::None,
            title,
        );
        dialog.set_title(title);
        dialog.set_secondary_text(Some(&message));
        dialog.add_button(safe, gtk::ResponseType::Cancel);
        dialog.add_button(action, gtk::ResponseType::Accept);
        dialog.set_default_response(gtk::ResponseType::Cancel);
        let act = std::cell::Cell::new(Some(act));
        dialog.connect_response(move |dialog, response| {
            // SAFETY: nothing else holds this dialog.
            unsafe { dialog.destroy() };
            if let (gtk::ResponseType::Accept, Some(act)) = (response, act.take()) {
                act();
            }
        });
        dialog.show_all();
    });
    #[cfg(not(target_os = "linux"))]
    let _ = app.run_on_main_thread(move || {
        let mut dialog = rfd::AsyncMessageDialog::new()
            .set_title(title)
            .set_description(message)
            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                safe.into(),
                action.into(),
            ));
        if let Some(window) = main_window(&handle) {
            dialog = dialog.set_parent(&window);
        }
        let choice = dialog.show();
        tauri::async_runtime::spawn(async move {
            if choice.await == rfd::MessageDialogResult::Custom(action.into()) {
                act();
            }
        });
    });
}

async fn download(app: AppHandle<Wry>, update: Update) {
    let items = app.state::<Items>();
    if items.downloading.swap(true, Ordering::Relaxed) {
        return;
    }
    let _ = items
        .check
        .set_text(format!("Downloading {}…", update.version));
    // Only kept in memory. If it is never installed, the next startup offers it again.
    change(&app, |state| state.announced = None);
    // The plugin checks the signature against the built-in key before returning the bytes.
    let result = update.download(|_, _| {}, || {}).await;
    items.downloading.store(false, Ordering::Relaxed);
    match result {
        Ok(bytes) => {
            let _ = items
                .check
                .set_text(format!("Restart to Update to {}…", update.version));
            *app.state::<Launcher>().update.lock().unwrap() = Some(Pending {
                update,
                bytes,
                restart: false,
            });
            ready(&app);
        }
        Err(e) => {
            let _ = items
                .check
                .set_text(format!("Update to {}…", update.version));
            offer_page(
                &app,
                "Update not downloaded",
                format!(
                    "The new version could not be downloaded, or its signature is not valid. \
                     Nothing was changed: {e}"
                ),
                Some(&update.version),
            );
        }
    }
}

/// What a restart would lose or stop, in the user's words.
fn interruptions(app: &AppHandle<Wry>, page: &Value) -> Vec<String> {
    let mut found = Vec::new();
    let files: Vec<_> = page["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !files.is_empty() {
        let files = files.join(", ");
        found.push(format!(
            "Files have unsaved changes: {files}. Square asks whether to save them. Other unsaved \
             text is lost."
        ));
    } else if page["unsaved"] == json!(true) {
        found.push("Unsaved changes are lost.".into());
    }
    if page["draft"] == json!(true) {
        found.push("The message you have not sent is lost.".into());
    }
    if page.is_null() {
        found.push("Unsaved text could not be checked. Save it first.".into());
    }
    if command_card::running(app) {
        found.push("Running commands are stopped.".into());
    }
    if app.state::<Launcher>().session_only() {
        found.push(
            "Your connection lasts until you quit. Connect again afterwards. Paused work on a \
             compatible endpoint cannot resume."
                .into(),
        );
    }
    found
}

/// Find what a restart would lose now. The page knows about unsaved text, so ask it.
fn look(app: &AppHandle<Wry>, then: impl FnOnce(&AppHandle<Wry>, Vec<String>) + Send + 'static) {
    // A browser sends the same event before it closes a tab. An editor that guards its text answers.
    const PAGE: &str = "(() => { try {
        const closing = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(closing);
        return {
          unsaved: closing.defaultPrevented,
          files: window.squareUnsavedPaths?.() ?? [],
          draft: Object.keys(sessionStorage).some(k => k.startsWith('square-draft:')),
        };
      } catch { return null } })()";
    let then = Arc::new(Mutex::new(Some(then)));
    let (handle, answer) = (app.clone(), Arc::clone(&then));
    let sent = main_window(app).is_some_and(|window| {
        window
            .eval_with_callback(PAGE, move |reply| {
                let then = answer.lock().unwrap().take();
                if let Some(then) = then {
                    let page = serde_json::from_str(&reply).unwrap_or_default();
                    then(&handle, interruptions(&handle, &page));
                }
            })
            .is_ok()
    });
    let then = then.lock().unwrap().take_if(|_| !sent);
    if let Some(then) = then {
        then(app, interruptions(app, &Value::Null));
    }
}

fn ready(app: &AppHandle<Wry>) {
    look(app, offer_restart);
}

fn offer_restart(app: &AppHandle<Wry>, found: Vec<String>) {
    let Some(version) = app
        .state::<Launcher>()
        .update
        .lock()
        .unwrap()
        .as_ref()
        .map(|pending| pending.update.version.clone())
    else {
        return;
    };
    let password = if asks_for_password() {
        " macOS then asks for an administrator's password."
    } else {
        ""
    };
    let (detail, button) = if found.is_empty() {
        (String::new(), "Restart Now")
    } else {
        (
            format!("\n\nIf you restart now:\n• {}", found.join("\n• ")),
            "Restart Anyway",
        )
    };
    let message = format!(
        "Square Harness {version} is downloaded and its signature checked. It will be \
         installed when you quit, or now if you restart.{password} A restart pauses work as when you \
         quit. Afterwards, Resume continues it. In a linked folder, send a new message instead.{detail}"
    );
    let handle = app.clone();
    choose(
        app,
        "Update ready",
        message,
        "When I Quit",
        button,
        // Work can have started, or text been typed, since this dialog opened.
        move || {
            look(&handle, move |app, now| {
                if now.iter().all(|item| found.contains(item)) {
                    restart(app);
                } else {
                    offer_restart(app, now);
                }
            })
        },
    );
}

/// Files with unsaved text are asked about first (`leave`). A Cancel there leaves the update for the next quit.
fn restart(app: &AppHandle<Wry>) {
    let main = app.clone();
    let _ = app.run_on_main_thread(move || crate::leave(&main, "Restart", restart_now));
}

fn restart_now(app: &AppHandle<Wry>) {
    if let Some(pending) = app.state::<Launcher>().update.lock().unwrap().as_mut() {
        pending.restart = true;
    }
    crate::quit(app);
}

/// Whether only an administrator may replace this copy: the app itself, or the folder it is in.
fn asks_for_password() -> bool {
    let exe = std::env::current_exe().ok();
    let exe = exe.as_deref().filter(|_| cfg!(target_os = "macos"));
    exe.is_some_and(|exe| !exe.ancestors().skip(3).take(2).all(writable))
}

/// A signal stops the app, as when Linux ends the session: there may be no time to install.
pub fn skip(app: &AppHandle<Wry>) {
    app.state::<Launcher>().update.lock().unwrap().take();
}

/// The app ends without `quit`, for example from the Dock or when a Mac shuts down. Nobody can answer
/// a dialog or type a password any more, and the new version starts the next time.
pub fn install_last(app: &AppHandle<Wry>) {
    let pending = app.state::<Launcher>().update.lock().unwrap().take();
    if let Some(Pending { update, bytes, .. }) = pending.filter(|_| !asks_for_password()) {
        if let Err(e) = update.install(bytes) {
            eprintln!("The update could not be installed: {e}");
        }
    }
}

/// Called once the harness has stopped and the app is about to exit: install a downloaded update,
/// and start the new version if the user asked for it. Returns false when there is nothing to
/// install.
pub fn install_on_exit(app: &AppHandle<Wry>) -> bool {
    let pending = app.state::<Launcher>().update.lock().unwrap().take();
    let Some(Pending {
        update,
        bytes,
        restart,
    }) = pending
    else {
        return false;
    };
    match update.install(bytes) {
        Ok(()) if restart => app.restart(),
        Ok(()) => app.exit(0),
        Err(e) => {
            let handle = app.clone();
            app.dialog()
                .message(format!(
                    "The update could not be installed. This version is unchanged and still \
                     works: {e}"
                ))
                .kind(MessageDialogKind::Error)
                .title("Update not installed")
                .show(move |_| handle.exit(0));
        }
    }
    true
}
