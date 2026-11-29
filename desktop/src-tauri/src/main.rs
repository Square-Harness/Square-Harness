// Step 0 spike: load a hand-started `--gui` server and log how the WebView handles
// links, new windows and downloads. Not the final launcher.
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder, Wry};
use url::{Origin, Url};

const AUTOTEST: &str = r#"
(async () => {
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const click = (href, attrs) => { const a = document.createElement('a'); a.href = href;
    Object.entries(attrs).forEach(([k, v]) => a.setAttribute(k, v)); document.body.appendChild(a); a.click(); a.remove(); };
  const blob = new Blob(['spike blob'], { type: 'text/plain' });
  click(URL.createObjectURL(blob), { download: 'spike-blob.txt' }); await wait(1500);
  click('/api/status', { download: 'spike-status.json' }); await wait(1500);
  click('data:text/plain,spike-data', { download: 'spike-data.txt' }); await wait(1500);
  click('https://example.com/?case=blank', { target: '_blank', rel: 'noopener noreferrer nofollow' }); await wait(1000);
  click('/api/status?case=same-origin-blank', { target: '_blank', rel: 'noopener' }); await wait(2500);
  window.open('https://example.org/?case=window-open'); await wait(1000);
  location.href = 'https://example.net/?case=top-level';
})();
"#;

// Real-click test: three large targets at fixed positions, clicked by xdotool on Linux.
const OVERLAY: &str = r#"
(() => {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:0;top:0;width:300px;z-index:99999;background:#fff';
  const make = (tag, text, top, setup) => { const e = document.createElement(tag); e.textContent = text;
    e.style.cssText = `display:block;position:fixed;left:0;top:${top}px;width:300px;height:80px;background:#fd0;font-size:20px`;
    setup(e); box.appendChild(e); };
  make('a', '1 external blank', 0, a => { a.href = 'https://example.com/?case=real-blank'; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; });
  make('a', '2 same-origin blank', 100, a => { a.href = '/api/status?case=real-same-origin'; a.target = '_blank'; a.rel = 'noopener'; });
  make('button', '3 window.open', 200, b => { b.onclick = () => window.open('https://example.org/?case=real-window-open'); });
  document.body.appendChild(box);
})();
"#;

#[derive(Clone)]
struct Policy {
    origin: Origin,
    downloads: PathBuf,
    autotest: bool,
    counter: Arc<AtomicUsize>,
}

fn window<'a>(app: &'a AppHandle<Wry>, label: &str, url: Url, policy: Policy, main: bool) -> WebviewWindowBuilder<'a, Wry, AppHandle<Wry>> {
    let nav = policy.clone();
    let win = policy.clone();
    let dl = policy.clone();
    let load = policy.clone();
    let handle = app.clone();
    let ran = Arc::new(AtomicBool::new(false));
    let name = label.to_string();
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title("Square Harness (spike)")
        .inner_size(1000.0, 700.0)
        .on_navigation(move |url| {
            let allow = url.origin() == nav.origin || matches!(url.scheme(), "blob" | "about");
            eprintln!("SPIKE navigation {} -> {}", redact(url), if allow { "allow" } else { "deny (would open in browser)" });
            allow
        })
        .on_new_window(move |url, features| {
            if url.origin() != win.origin {
                eprintln!("SPIKE new-window {} -> deny (would open in browser)", redact(&url));
                return NewWindowResponse::Deny;
            }
            let label = format!("child{}", win.counter.fetch_add(1, Ordering::SeqCst));
            let builder = window(&handle, &label, url.clone(), win.clone(), false);
            #[cfg(target_os = "macos")]
            let builder = builder.with_webview_configuration(features.opener().target_configuration.clone());
            #[cfg(target_os = "linux")]
            let builder = builder.with_related_view(features.opener().webview.clone());
            match builder.build() {
                Ok(child) => {
                    eprintln!("SPIKE new-window same-origin {} -> created {}", redact(&url), label);
                    NewWindowResponse::Create { window: child }
                }
                Err(e) => {
                    eprintln!("SPIKE new-window same-origin {} -> create failed: {e}", redact(&url));
                    NewWindowResponse::Deny
                }
            }
        })
        .on_download(move |_webview, event| {
            match event {
                DownloadEvent::Requested { url, destination } => {
                    let file = destination.file_name().map(|n| n.to_owned()).unwrap_or_else(|| "download".into());
                    *destination = dl.downloads.join(file);
                    eprintln!("SPIKE download requested {} -> {:?}", redact(&url), destination.file_name());
                }
                DownloadEvent::Finished { url, success, .. } => {
                    eprintln!("SPIKE download finished {} success={}", redact(&url), success);
                }
                _ => {}
            }
            true
        })
        .on_page_load(move |w, payload| {
            eprintln!("SPIKE [{}] page-load {:?} {}", name, payload.event(), redact(payload.url()));
            if payload.event() != PageLoadEvent::Finished || ran.swap(true, Ordering::SeqCst) {
                return;
            }
            if main && load.autotest {
                let w = w.clone();
                let script = if std::env::var("SH_SPIKE_OVERLAY").is_ok() { OVERLAY } else { AUTOTEST };
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(3));
                    let _ = w.eval(script);
                });
            } else if !main {
                let tag = name.clone();
                let _ = w.eval_with_callback("document.body.innerText.slice(0, 70)", move |text| {
                    eprintln!("SPIKE [{}] content {}", tag, text);
                });
            }
        })
}

fn main() {
    let target = Url::parse(&std::env::var("SH_SPIKE_URL").expect("set SH_SPIKE_URL")).expect("valid URL");
    let policy = Policy {
        origin: target.origin(),
        downloads: PathBuf::from(std::env::var("SH_SPIKE_DOWNLOADS").expect("set SH_SPIKE_DOWNLOADS")),
        autotest: std::env::var("SH_SPIKE_AUTOTEST").is_ok(),
        counter: Arc::new(AtomicUsize::new(0)),
    };
    tauri::Builder::default()
        .setup(move |app| {
            window(app.handle(), "main", target.clone(), policy.clone(), true).build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the spike");
}

fn redact(url: &Url) -> String {
    let mut shown = url.clone();
    if url.query_pairs().any(|(k, _)| k == "token") {
        shown.set_query(Some("token=[redacted]"));
    }
    shown.to_string()
}
