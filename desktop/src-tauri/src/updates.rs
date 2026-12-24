// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Signed updates of the app itself (Tauri's updater): the AppImage on Linux and the app bundle
//! on macOS. The feed and each package are signed with the maintainers' key; a build without the
//! public key (development builds, CI test builds) offers the Releases page instead. A package
//! installed from the .deb is updated by installing the new .deb, like any Debian package.
//!
//! The new version is downloaded and its signature checked while work goes on; running work is
//! then paused exactly as when the app quits, the new version replaces the old one and the app
//! starts again. The workspace, settings, saved key and LaTeX live outside the app and are kept.

use crate::Launcher;
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

pub struct Pending {
    update: Update,
    bytes: Vec<u8>,
}

/// Why this copy of the app cannot update itself, if it cannot.
fn unsupported(app: &AppHandle<Wry>) -> Option<String> {
    let key = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .unwrap_or_default();
    if key.trim().is_empty() {
        return Some(
            "This build of Square Harness does not update itself (it carries no update key). \
             New versions are on the Releases page."
                .into(),
        );
    }
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_none() {
        return Some(
            "This copy was installed from the .deb package: download the new .deb from the \
             Releases page and install it the same way (your workspace and settings are kept)."
                .into(),
        );
    }
    None
}

fn tell(app: &AppHandle<Wry>, title: &str, message: String, kind: MessageDialogKind) {
    app.dialog()
        .message(message)
        .kind(kind)
        .title(title)
        .show(|_| {});
}

fn offer_releases(app: &AppHandle<Wry>, message: String) {
    let handle = app.clone();
    app.dialog()
        .message(message)
        .title("Updates")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Open Releases".into(),
            "Close".into(),
        ))
        .show(move |open| {
            if open {
                use tauri_plugin_opener::OpenerExt;
                let _ = handle.opener().open_url(crate::RELEASES, None::<&str>);
            }
        });
}

/// The Check for Updates menu item.
pub fn check(app: &AppHandle<Wry>) {
    if let Some(reason) = unsupported(app) {
        offer_releases(app, reason);
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let current = handle.package_info().version.to_string();
        let found = match handle.updater() {
            Ok(updater) => updater.check().await,
            Err(e) => Err(e),
        };
        match found {
            Ok(None) => tell(
                &handle,
                "Updates",
                format!("Square Harness {current} is the latest version."),
                MessageDialogKind::Info,
            ),
            Ok(Some(update)) => ask(&handle, update),
            Err(e) => offer_releases(
                &handle,
                format!("Could not check for updates: {e}\n\nYou can also download new versions from the Releases page."),
            ),
        }
    });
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
        "Square Harness {} is available (you have {}).{notes}\n\nDownload it now? Running work is \
         paused when the new version is installed, as when you quit, and continues after the \
         restart. Your workspace and settings are not touched.",
        update.version, update.current_version
    );
    app.dialog()
        .message(message)
        .title("Update available")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Download and Install".into(),
            "Later".into(),
        ))
        .show(move |yes| {
            if yes {
                tauri::async_runtime::spawn(download(handle, update));
            }
        });
}

async fn download(app: AppHandle<Wry>, update: Update) {
    // The plugin checks the signature against the built-in key before returning the bytes.
    match update.download(|_, _| {}, || {}).await {
        Ok(bytes) => {
            let version = update.version.clone();
            *app.state::<Launcher>().update.lock().unwrap() = Some(Pending { update, bytes });
            let handle = app.clone();
            app.dialog()
                .message(format!(
                    "Square Harness {version} is downloaded and its signature checked. Restart now \
                     to install it?"
                ))
                .title("Update ready")
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Restart Now".into(),
                    "When I Quit".into(),
                ))
                .show(move |now| {
                    if now {
                        let main = handle.clone();
                        let _ = handle
                            .run_on_main_thread(move || crate::leave(&main, "Quit", crate::quit));
                    }
                });
        }
        Err(e) => offer_releases(
            &app,
            format!(
                "The update could not be downloaded or its signature is not valid, so nothing was \
                 changed: {e}"
            ),
        ),
    }
}

/// Called once the harness has stopped and the app is about to exit: install a downloaded
/// update and start the new version. Returns false when there is nothing to install.
pub fn install_on_exit(app: &AppHandle<Wry>) -> bool {
    let pending = app.state::<Launcher>().update.lock().unwrap().take();
    let Some(Pending { update, bytes }) = pending else {
        return false;
    };
    match update.install(bytes) {
        Ok(()) => app.restart(),
        Err(e) => {
            let handle = app.clone();
            app.dialog()
                .message(format!(
                    "The update could not be installed; this version is unchanged and still works: \
                     {e}"
                ))
                .kind(MessageDialogKind::Error)
                .title("Update not installed")
                .show(move |_| handle.exit(0));
            true
        }
    }
}
