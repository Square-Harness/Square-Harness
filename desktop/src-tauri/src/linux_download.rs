//! Choose destinations asynchronously on the GTK thread. Wry's synchronous download
//! callback cannot wait for an rfd task that also needs the GTK main loop.
use gtk::glib::{ffi, gobject_ffi, subclass::SignalId, translate::IntoGlib, Value};
use gtk::prelude::*;
use std::cell::{Cell, RefCell};
use std::path::Path;
use std::rc::Rc;
use tauri::{WebviewWindow, Wry};
use webkit2gtk::{Download, DownloadError, DownloadExt, URIRequestExt, WebContext, WebViewExt};

pub fn install(window: &WebviewWindow<Wry>) -> tauri::Result<()> {
    window.with_webview(|webview| {
        // Related windows share this context. Run before Wry's default download handler,
        // which otherwise claims decide-destination and saves straight to Downloads.
        let context = webview.inner().context().expect("WebKit context");
        let signal = SignalId::lookup("download-started", WebContext::static_type())
            .expect("WebKit download signal")
            .into_glib();
        // The context pointer is compared for identity during emission. The weak
        // notification removes the hook before that address can be used again.
        let hook = unsafe {
            gobject_ffi::g_signal_add_emission_hook(
                signal,
                0,
                Some(download_started),
                context.as_ptr().cast(),
                None,
            )
        };
        assert_ne!(hook, 0, "WebKit download emission hook");
        context.add_weak_ref_notify_local(move || unsafe {
            gobject_ffi::g_signal_remove_emission_hook(signal, hook);
        });
    })
}

unsafe extern "C" fn download_started(
    _: *mut gobject_ffi::GSignalInvocationHint,
    n_values: u32,
    values: *const gobject_ffi::GValue,
    context: ffi::gpointer,
) -> ffi::gboolean {
    // GLib provides the context instance followed by the download, both alive for
    // this emission. Only handle the WebKit context owned by this app.
    if n_values == 2 && gobject_ffi::g_value_get_object(values).cast() == context {
        let value = &*values.add(1).cast::<Value>();
        if let Ok(download) = value.get::<Download>() {
            download.connect_decide_destination(choose_destination);
            download.connect_failed(|download, error| {
                if !error.matches(DownloadError::CancelledByUser) {
                    if let Some(url) = download.request().and_then(|request| request.uri()) {
                        eprintln!("Download did not finish: {}", crate::logfile::redact(&url));
                    }
                }
            });
        }
    }
    ffi::GTRUE
}

fn choose_destination(download: &Download, suggested: &str) -> bool {
    let parent = download
        .web_view()
        .and_then(|view| view.toplevel())
        .and_then(|widget| widget.downcast::<gtk::Window>().ok());
    let dialog = gtk::FileChooserDialog::with_buttons(
        Some("Save As"),
        parent.as_ref(),
        gtk::FileChooserAction::Save,
        &[
            ("_Cancel", gtk::ResponseType::Cancel),
            ("_Save", gtk::ResponseType::Accept),
        ],
    );
    dialog.set_modal(true);
    dialog.set_destroy_with_parent(true);
    dialog.set_default_response(gtk::ResponseType::Accept);
    if let Some(folder) = gtk::glib::user_special_dir(gtk::glib::UserDirectory::Downloads) {
        dialog.set_current_folder(folder);
    }
    let name = Path::new(suggested)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("download");
    dialog.set_current_name(name);

    let overwrite = Rc::new(RefCell::new(None));
    dialog.set_do_overwrite_confirmation(true);
    dialog.connect_confirm_overwrite({
        let overwrite = Rc::clone(&overwrite);
        move |dialog| {
            *overwrite.borrow_mut() = dialog.filename();
            gtk::FileChooserConfirmation::Confirm
        }
    });

    let pending = Rc::new(Cell::new(true));
    dialog.connect_response({
        let (download, pending) = (download.clone(), Rc::clone(&pending));
        move |dialog, response| {
            if !pending.replace(false) {
                return;
            }
            let path = (response == gtk::ResponseType::Accept)
                .then(|| dialog.filename())
                .flatten();
            if let Some(path) = path.as_ref().and_then(|path| path.to_str()) {
                download
                    .set_allow_overwrite(overwrite.borrow().as_deref() == Some(Path::new(path)));
                download.set_destination(path);
            } else {
                download.cancel();
            }
            if response != gtk::ResponseType::DeleteEvent {
                dialog.close();
            }
        }
    });
    dialog.connect_destroy({
        let (download, pending) = (download.clone(), Rc::clone(&pending));
        move |_| {
            if pending.replace(false) {
                download.cancel();
            }
        }
    });
    download.connect_finished({
        let dialog = dialog.downgrade();
        move |_| {
            if pending.replace(false) {
                if let Some(dialog) = dialog.upgrade() {
                    dialog.close();
                }
            }
        }
    });
    dialog.show();

    // WebKit waits for set_destination or cancel while the GTK loop continues to run.
    true
}
