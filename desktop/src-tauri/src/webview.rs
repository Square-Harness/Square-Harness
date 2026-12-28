//! Windows and the WebView boundary (step 0 of the plan verified these rules on WKWebView and
//! WebKitGTK):
//! - The window may show the bundled launcher pages, the harness origin, `blob:` and `about:`.
//! - External http(s) and mailto links open in the default browser. macOS reports
//!   `target="_blank"` through navigation, Linux through new-window requests, so both routes do it.
//! - Same-origin new windows (images, attachments, "Open the PDF") open in the app: the browser
//!   has no session cookie. They are built from the opener's WebView configuration so they share it.
//! - Everything else (`file:`, `data:`, `javascript:`, custom schemes) is refused.
//! - Downloads ask where to save with a native panel.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
#[cfg(not(target_os = "linux"))]
use tauri::webview::DownloadEvent;
use tauri::webview::{NewWindowResponse, PermissionKind, PermissionResponse};
use tauri::{AppHandle, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};
use tauri_plugin_opener::OpenerExt;
use url::{Origin, Url};

pub type HarnessOrigin = Arc<RwLock<Option<Origin>>>;

static CHILDREN: AtomicUsize = AtomicUsize::new(0);

enum Route {
    Inside,
    Browser,
    Refuse,
}

fn route(url: &Url, harness: &HarnessOrigin) -> Route {
    match url.scheme() {
        "tauri" => Route::Inside,
        "blob" | "about" => Route::Inside,
        "http" | "https" => {
            let same = harness
                .read()
                .unwrap()
                .as_ref()
                .is_some_and(|origin| *origin == url.origin());
            let launcher_page = url.host_str() == Some("tauri.localhost");
            if same || launcher_page {
                Route::Inside
            } else {
                Route::Browser
            }
        }
        "mailto" => Route::Browser,
        _ => Route::Refuse,
    }
}

fn to_browser(app: &AppHandle<Wry>, url: &Url) {
    if let Err(error) = app.opener().open_url(url.as_str(), None::<&str>) {
        eprintln!("Could not open {url} in the browser: {error}");
    }
}

pub fn launcher_page(view: &str) -> Url {
    let base = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    Url::parse(&format!("{base}/index.html?view={view}")).expect("valid launcher URL")
}

pub fn build<'a>(
    app: &'a AppHandle<Wry>,
    label: &str,
    url: WebviewUrl,
    harness: HarnessOrigin,
) -> WebviewWindowBuilder<'a, Wry, AppHandle<Wry>> {
    let (nav_app, nav_origin) = (app.clone(), Arc::clone(&harness));
    let (win_app, win_origin) = (app.clone(), Arc::clone(&harness));
    let builder = WebviewWindowBuilder::new(app, label, url)
        .title("Square Harness")
        .inner_size(1280.0, 860.0)
        .min_inner_size(420.0, 480.0)
        // Dictation records in its own worker (dictation.rs). A page never gets the microphone or the camera.
        .on_permission_request(|_, kind| match kind {
            PermissionKind::Microphone | PermissionKind::Camera => PermissionResponse::Deny,
            _ => PermissionResponse::Default,
        })
        .on_navigation(move |url| match route(url, &nav_origin) {
            Route::Inside => true,
            Route::Browser => {
                to_browser(&nav_app, url);
                false
            }
            Route::Refuse => false,
        })
        .on_new_window(move |url, features| match route(&url, &win_origin) {
            Route::Inside if url.scheme() == "http" => {
                let label = format!("view-{}", CHILDREN.fetch_add(1, Ordering::SeqCst));
                let builder = build(
                    &win_app,
                    &label,
                    WebviewUrl::External(url.clone()),
                    Arc::clone(&win_origin),
                );
                #[cfg(target_os = "macos")]
                let builder = builder
                    .with_webview_configuration(features.opener().target_configuration.clone());
                #[cfg(target_os = "linux")]
                let builder = builder.with_related_view(features.opener().webview.clone());
                match builder.build() {
                    Ok(window) => {
                        #[cfg(target_os = "linux")]
                        if let Err(error) = reload_ended_page(&window) {
                            eprintln!("Could not watch the page in {label}: {error}");
                        }
                        NewWindowResponse::Create { window }
                    }
                    Err(error) => {
                        eprintln!("Could not open a window for {url}: {error}");
                        NewWindowResponse::Deny
                    }
                }
            }
            Route::Browser => {
                to_browser(&win_app, &url);
                NewWindowResponse::Deny
            }
            _ => NewWindowResponse::Deny,
        });
    #[cfg(target_os = "linux")]
    return builder;
    #[cfg(not(target_os = "linux"))]
    builder.on_download(|_webview, event| match event {
        DownloadEvent::Requested { destination, .. } => {
            let name = destination
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "download".into());
            let mut dialog = rfd::FileDialog::new().set_file_name(&name);
            if let Some(folder) = destination.parent().filter(|p| p.is_dir()) {
                dialog = dialog.set_directory(folder);
            }
            match dialog.save_file() {
                Some(path) => {
                    *destination = path;
                    true
                }
                None => false,
            }
        }
        DownloadEvent::Finished { success, url, .. } => {
            if !success {
                eprintln!(
                    "Download did not finish: {}",
                    crate::logfile::redact(url.as_str())
                );
            }
            true
        }
        _ => true,
    })
}

pub fn main_window(app: &AppHandle<Wry>) -> Option<WebviewWindow<Wry>> {
    use tauri::Manager;
    app.get_webview_window("main")
}

/// When the page's process ends, for example for lack of memory, WebKitGTK keeps the last picture
/// in the window and ignores every click. Load the page again, as Tauri does on a Mac. Wait a second
/// first, so that a page that ends each time cannot keep the computer busy.
#[cfg(target_os = "linux")]
pub fn reload_ended_page(window: &WebviewWindow<Wry>) -> tauri::Result<()> {
    use gtk::glib::{self, clone::Downgrade};
    use webkit2gtk::WebViewExt;
    window.with_webview(|webview| {
        webview
            .inner()
            .connect_web_process_terminated(|view, reason| {
                eprintln!("The page ended ({reason:?}). Loading it again.");
                let view = view.downgrade();
                glib::timeout_add_local_once(std::time::Duration::from_secs(1), move || {
                    // The launcher may be loading another page by now.
                    if let Some(view) = view.upgrade().filter(|view| !view.is_loading()) {
                        view.reload();
                    }
                });
            });
    })
}
