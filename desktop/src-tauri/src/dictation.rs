// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//! Offline dictation. A Python worker of the bundled runtime (`dictation.py`) owns the
//! microphone and the model; the chat page only receives text, through the
//! `<square-dictation>` element of `dictation.js`. The worker answers one JSON line per
//! request. Requests run one at a time, off the async runtime; a cancel that arrives
//! during a long request (download, loading, transcription) stops the worker instead.
use serde_json::{json, Value};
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

pub struct Dictation {
    token: [u8; 32],
    /// Held for the whole of one request.
    pipes: Mutex<Option<(ChildStdin, BufReader<ChildStdout>)>>,
    /// Locked only briefly, so that a cancel can stop a busy worker.
    worker: Mutex<Option<Worker>>,
}

/// The script keeps the token in its closure: other scripts of the page cannot call the worker.
pub fn initialize(app: &tauri::AppHandle<Wry>) -> Result<String, String> {
    let mut token = [0; 32];
    getrandom::fill(&mut token).map_err(|e| e.to_string())?;
    app.manage(Dictation {
        token,
        pipes: Mutex::new(None),
        worker: Mutex::new(None),
    });
    Ok(include_str!("dictation.js").replace("[/*TOKEN*/]", &json!(token).to_string()))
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
    token: [u8; 32],
    action: String,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || run(&window, token, &action))
        .await
        .map_err(|e| e.to_string())?
}

fn run(window: &WebviewWindow<Wry>, token: [u8; 32], action: &str) -> Result<Value, String> {
    let state = window.try_state::<Dictation>().ok_or(UNAVAILABLE)?;
    let launcher = window.state::<crate::Launcher>();
    let url = window.url().map_err(|e| e.to_string())?;
    let chat = url.path() == "/" && launcher.origin.read().unwrap().as_ref() == Some(&url.origin());
    if window.label() != "main" || token != state.token || !chat {
        return Err(UNAVAILABLE.into());
    }
    if action == "cancel" && state.pipes.try_lock().is_err() {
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
        let info = exchange(&state, &launcher.paths, &json!({ "action": "status" }))?;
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
    exchange(&state, &launcher.paths, &request)
}

/// One request to the worker, started if needed. Held for the whole request.
fn exchange(
    state: &Dictation,
    paths: &crate::settings::Paths,
    request: &Value,
) -> Result<Value, String> {
    let mut pipes = state.pipes.lock().unwrap();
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
    match reply["error"].as_str() {
        Some(error) => Err(error.to_owned()),
        None => Ok(reply),
    }
}
