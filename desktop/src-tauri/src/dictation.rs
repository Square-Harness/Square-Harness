// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//! Offline dictation. A Python worker of the bundled runtime (`dictation.py`) owns the
//! microphone and the model; the chat page only receives text, through the
//! `<square-dictation>` element of `dictation.js`. The worker answers one JSON line per
//! request. Requests run one at a time, off the async runtime. A cancel stops the worker, and so does
//! the end of a recording: the model keeps no memory between two dictations.
use ring::hmac;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, WebviewWindow, Wry};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

const UNAVAILABLE: &str = "Dictation unavailable.";

/// Killed when replaced or dropped, which also releases the microphone.
struct Worker(Child);
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// What the script signs: the action, a number its page drew when it loaded, and its place in that page's requests.
#[derive(Deserialize)]
struct Request {
    action: String,
    page: u64,
    count: u64,
}

/// The requests already received from the last page: all those up to `floor`, and the later ones that overtook
/// another.
#[derive(Default)]
struct Received {
    page: u64,
    /// The pages before it: none of their requests is taken any more.
    left: HashSet<u64>,
    floor: u64,
    later: BTreeSet<u64>,
    /// The last cancel: an older request it overtook must not open the microphone or download.
    cancelled: u64,
}

impl Received {
    /// False for a request received before: a copy of it, sent again by another script of the page.
    fn accept(&mut self, page: u64, count: u64) -> bool {
        if self.left.contains(&page) {
            return false;
        }
        if page != self.page {
            let mut left = std::mem::take(&mut self.left);
            left.insert(self.page);
            *self = Self {
                page,
                left,
                ..Self::default()
            };
        }
        if count <= self.floor || !self.later.insert(count) {
            return false;
        }
        while self.later.remove(&(self.floor + 1)) {
            self.floor += 1;
        }
        true
    }
}

pub struct Dictation {
    verification_key: hmac::Key,
    received: Mutex<Received>,
    /// Held for the whole of one request.
    pipes: Mutex<Option<(ChildStdin, BufReader<ChildStdout>)>>,
    /// Locked only briefly, so that a cancel can stop a busy worker.
    worker: Mutex<Option<Worker>>,
}

/// The script keeps the signing key in its closure: another script of the page can see its requests, but neither
/// make one nor send one again.
pub fn initialize(app: &tauri::AppHandle<Wry>) -> Result<String, String> {
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
    app.manage(Dictation {
        verification_key: hmac::Key::new(hmac::HMAC_SHA256, &secret),
        received: Mutex::default(),
        pipes: Mutex::new(None),
        worker: Mutex::new(None),
    });
    Ok(include_str!("dictation.js").replace("[/*KEY*/]", &json!(secret).to_string()))
}

/// Stop the worker with the app or the page (reload, restarted harness): a download in progress ends and the microphone closes.
pub fn shutdown(app: &tauri::AppHandle<Wry>) {
    if let Some(state) = app.try_state::<Dictation>() {
        state.worker.lock().unwrap().take();
    }
}

#[tauri::command]
pub async fn dictate(
    window: WebviewWindow<Wry>,
    payload: String,
    tag: Vec<u8>,
) -> Result<Value, String> {
    let state = window.try_state::<Dictation>().ok_or(UNAVAILABLE)?;
    hmac::verify(&state.verification_key, payload.as_bytes(), &tag).map_err(|_| UNAVAILABLE)?;
    let request: Request = serde_json::from_str(&payload).map_err(|_| UNAVAILABLE)?;
    if !state
        .received
        .lock()
        .unwrap()
        .accept(request.page, request.count)
    {
        return Err(UNAVAILABLE.into());
    }
    tauri::async_runtime::spawn_blocking(move || run(&window, &request))
        .await
        .map_err(|e| e.to_string())?
}

fn run(window: &WebviewWindow<Wry>, signed: &Request) -> Result<Value, String> {
    let action = signed.action.as_str();
    let state = window.try_state::<Dictation>().ok_or(UNAVAILABLE)?;
    let launcher = window.state::<crate::Launcher>();
    let url = window.url().map_err(|e| e.to_string())?;
    let chat = url.path() == "/" && launcher.origin.read().unwrap().as_ref() == Some(&url.origin());
    if window.label() != "main" || !chat {
        return Err(UNAVAILABLE.into());
    }
    if action == "cancel" {
        let mut received = state.received.lock().unwrap();
        if received.page == signed.page {
            received.cancelled = received.cancelled.max(signed.count);
        }
        drop(received);
        state.worker.lock().unwrap().take();
        return Ok(Value::Null);
    }
    let mut request = json!({ "action": action });
    if action == "folder" || action == "destination" {
        let title = if action == "folder" {
            "Choose the folder of the dictation model"
        } else {
            "Choose where to install the dictation model"
        };
        let Some(picked) = window
            .dialog()
            .file()
            .set_title(title)
            .blocking_pick_folder()
        else {
            return Ok(Value::Null);
        };
        request["path"] = json!(picked.into_path().map_err(|e| e.to_string())?);
    }
    if action == "record" && !window.is_focused().unwrap_or(false) {
        return Err("Return to the window to dictate.".into());
    }
    if action == "reveal" {
        // Only the folder of the model in use, as the worker reports it; never a path from the page.
        let info = exchange(&state, &launcher.paths, &json!({ "action": "status" }), signed)?;
        let folder = info["found"]
            .as_str()
            .filter(|_| info["configured"] == true)
            .ok_or("No model is in use.")?;
        return window
            .opener()
            .reveal_item_in_dir(folder)
            .map(|_| Value::Null)
            .map_err(|e| e.to_string());
    }
    exchange(&state, &launcher.paths, &request, signed)
}

/// One request to the worker, started if needed. Held for the whole request.
fn exchange(
    state: &Dictation,
    paths: &crate::settings::Paths,
    request: &Value,
    signed: &Request,
) -> Result<Value, String> {
    // Read once the worker is this request's: a cancel either is seen here or finds the worker to stop.
    let overtaken = || {
        let received = state.received.lock().unwrap();
        signed.action != "status"
            && (signed.page != received.page || signed.count < received.cancelled)
    };
    let mut pipes = state.pipes.lock().unwrap();
    if overtaken() {
        return Err("Dictation stopped.".into());
    }
    if state.worker.lock().unwrap().is_none() {
        *pipes = None; // stopped since the last request
    }
    if pipes.is_none() {
        // The worker inherits the environment like the harness: Linux audio needs the
        // session's variables. Isolated mode (-I) ignores the PYTHON* ones.
        let mut child = Command::new(paths.interpreter())
            .args(["-I", "-B", "-u", "-m", "dictation"])
            .arg(paths.data.join("dictation"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let io = (
            child.stdin.take().unwrap(),
            BufReader::new(child.stdout.take().unwrap()),
        );
        *state.worker.lock().unwrap() = Some(Worker(child));
        *pipes = Some(io);
        if overtaken() {
            return Err("Dictation stopped.".into());
        }
    }
    let (stdin, stdout) = pipes.as_mut().unwrap();
    let mut line = String::new();
    let reply = writeln!(stdin, "{request}")
        .ok()
        .and_then(|_| stdout.read_line(&mut line).ok())
        .filter(|read| *read > 0)
        .and_then(|_| serde_json::from_str::<Value>(&line).ok());
    let Some(reply) = reply else {
        // Stopped, cancelled or out of step: start a fresh worker next time.
        *pipes = None;
        state.worker.lock().unwrap().take();
        return Err("Dictation stopped.".into());
    };
    let failed = !reply["error"].is_null();
    if signed.action == "stop" || signed.action == "record" && failed {
        *pipes = None;
        state.worker.lock().unwrap().take();
    }
    match reply["error"].as_str() {
        Some(error) => Err(error.to_owned()),
        None => Ok(reply),
    }
}
