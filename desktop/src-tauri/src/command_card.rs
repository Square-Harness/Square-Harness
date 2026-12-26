// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! The native command card lives inside the current chat. Neither the Python
//! proposal socket nor a web approval endpoint can decide a host command.
use crate::commands::{CommandProfile, Commands, Mode};
use ring::hmac;
use serde::Deserialize;
use serde_json::Value;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{ipc::CapabilityBuilder, AppHandle, Manager, WebviewWindow, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use url::Url;

struct Active {
    commands: Mutex<Commands>,
    verification_key: hmac::Key,
}

/// Install only at document start on the main WebView. Keep the signing key
/// inside the closure. An IPC request copied from a list refresh cannot be
/// turned into a decision. A decision covers the exact command and directory.
pub fn initialize(app: &AppHandle<Wry>) -> Result<String, String> {
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
    app.manage(Active {
        commands: Mutex::new(Commands::default()),
        verification_key: hmac::Key::new(hmac::HMAC_SHA256, &secret),
    });
    let script = include_str!("command_bridge.js")
        .replace("/*KEY*/", &serde_json::json!(secret).to_string())
        .replace("/*CARD*/", include_str!("command_card.js"));
    Ok(script)
}

/// Give the exact loopback origin of this launch only the card operation.
/// Recheck the live origin on every call, since the port may change on restart.
pub fn enable(app: &AppHandle<Wry>, url: &Url) -> Result<(), String> {
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.path() != "/" {
        return Err("The workspace is not on the desktop loopback origin.".into());
    }
    app.add_capability(
        CapabilityBuilder::new("inline-commands")
            .local(false)
            .webview("main")
            .remote(url.origin().ascii_serialization())
            .permission("chat-commands"),
    )
    .map_err(|e| e.to_string())
}

pub fn connect(
    app: &AppHandle<Wry>,
    workspace: &std::path::Path,
    provider: &str,
    api_key: Option<&str>,
) -> Result<UnixStream, String> {
    std::fs::create_dir_all(workspace).map_err(|e| format!("Cannot prepare the workspace: {e}"))?;
    let launcher = app.state::<crate::Launcher>();
    let handle = app.clone();
    let lab = launcher.lab.clone();
    let session = Commands::new(
        workspace,
        CommandProfile {
            path: launcher.paths.data.clone(),
            provider,
            api_key,
        },
        launcher.path_env(),
        launcher.paths.sandbox_helper(),
        launcher.paths.interpreter(),
        move || matches!(*lab.lock().unwrap(), crate::lab::Status::Ready { .. }),
        move || {
            // Only a wake-up. The webview fetches its own authorized metadata.
            let app = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                if let Some(window) = app.get_webview_window("main") {
                    let _ =
                        window.eval("window.dispatchEvent(new Event('square-command-changed'))");
                }
            });
        },
    )?;
    let socket = session
        .connect()
        .map_err(|e| format!("Cannot connect desktop commands: {e}"))?;
    *app.state::<Active>().commands.lock().unwrap() = session;
    Ok(socket)
}

/// Whether a command that quitting would stop is still running in any conversation.
pub fn running(app: &AppHandle<Wry>) -> bool {
    app.state::<Active>().commands.lock().unwrap().running()
}

pub fn shutdown(app: &AppHandle<Wry>) {
    app.state::<Active>().commands.lock().unwrap().shutdown();
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    CommandChanges {
        chat: String,
        epoch: String,
        gesture: [u8; 16],
        request: Value,
    },
    CommandTrash {
        chat: String,
        epoch: String,
        id: String,
    },
    CommandLeft {
        chat: String,
        gesture: [u8; 16],
        request: Value,
        leaving: Option<String>,
    },
    CommandLeave {
        #[serde(rename = "chat")]
        _chat: String,
        leaving: String,
        failed: Vec<(String, String)>,
    },
    CommandList {
        chat: String,
    },
    CommandPick {
        chat: String,
        epoch: String,
    },
    CommandFolders {
        chat: String,
        epoch: String,
        project: Vec<String>,
    },
    CommandKnown {
        chat: String,
        epoch: String,
        id: String,
        path: PathBuf,
    },
    CommandNested {
        chat: String,
        epoch: String,
        path: String,
    },
    CommandReveal {
        chat: String,
        epoch: String,
        #[serde(default)]
        file: Option<String>,
        #[serde(default)]
        path: Option<String>,
    },
    CommandRead {
        chat: String,
        epoch: String,
        turn: String,
        allow: bool,
        remember: bool,
    },
    CommandLink {
        chat: String,
        epoch: String,
        token: Option<String>,
    },
    CommandMode {
        chat: String,
        workspace: PathBuf,
        mode: Mode,
        epoch: String,
        #[serde(default)]
        allow_edits: bool,
    },
    CommandTurn {
        chat: String,
        target: String,
        epoch: String,
        gesture: [u8; 16],
        message: Value,
    },
    CommandOutput {
        chat: String,
        id: String,
    },
    CommandDecide {
        chat: String,
        id: String,
        workdir: PathBuf,
        command: String,
        approve: bool,
    },
    CommandFolder {
        chat: String,
        id: String,
    },
    CommandStop {
        chat: String,
        id: String,
    },
    CommandLatex {
        chat: String,
    },
}

fn authorized(window: &WebviewWindow<Wry>, chat: &str) -> Result<Commands, String> {
    let url = window
        .url()
        .map_err(|_| "Cannot determine the active chat.")?;
    let route = url
        .fragment()
        .unwrap_or("")
        .trim_start_matches('/')
        .split('?')
        .next()
        .unwrap_or("");
    let visible_chat = match route {
        "" | "free" => Some(""),
        path => path
            .strip_prefix("free/")
            .and_then(|path| path.split('/').next()),
    };
    if visible_chat != Some(chat) {
        return Err(RETURN.into());
    }
    session(window)
}

const RETURN: &str = "Return to the original conversation to review this command.";

/// The main window on the live origin, whatever it shows.
fn session(window: &WebviewWindow<Wry>) -> Result<Commands, String> {
    let app = window.app_handle();
    let launcher = app.state::<crate::Launcher>();
    let url = window.url().map_err(|_| RETURN)?;
    if window.label() != "main"
        || url.path() != "/"
        || launcher.origin.read().unwrap().as_ref() != Some(&url.origin())
    {
        return Err(RETURN.into());
    }
    let commands = app.state::<Active>().commands.lock().unwrap().clone();
    Ok(commands)
}

#[tauri::command]
pub async fn chat_command(
    window: WebviewWindow<Wry>,
    payload: String,
    tag: Vec<u8>,
) -> Result<Value, String> {
    let app = window.app_handle();
    hmac::verify(
        &app.state::<Active>().verification_key,
        payload.as_bytes(),
        &tag,
    )
    .map_err(|_| "Only the desktop command card can make this request.")?;
    let request: Request =
        serde_json::from_str(&payload).map_err(|_| "Invalid command card request.")?;
    match request {
        Request::CommandChanges {
            chat,
            epoch,
            gesture,
            request,
        } => {
            return authorized(&window, &chat)?.change_ticket(chat, epoch, gesture, request);
        }
        Request::CommandLeft {
            chat,
            gesture,
            request,
            leaving,
        } => {
            // Leaving, the window can show a page that is no conversation. Its word came from the user's own answer.
            let session = match &leaving {
                Some(word) if crate::saving(word) => session(&window)?,
                Some(_) => return Err("Save the files again.".into()),
                None => authorized(&window, &chat)?,
            };
            return session.left_ticket(&chat, gesture, request, leaving.is_some());
        }
        Request::CommandLeave {
            leaving, failed, ..
        } => {
            session(&window)?;
            crate::saved(app, &leaving, &failed)?;
        }
        Request::CommandTrash { chat, epoch, id } => {
            let item = authorized(&window, &chat)?.trash_item(&chat, &epoch, &id)?;
            let (title, text) = item.question();
            // Only this button's own answer is a yes. The dialog closed in any other way moves nothing.
            let accepted = window
                .dialog()
                .message(text)
                .title(title)
                .kind(MessageDialogKind::Warning)
                .parent(&window)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Move to Trash".into(),
                    "Cancel".into(),
                ))
                .blocking_show();
            if accepted {
                let session = authorized(&window, &chat)?;
                session.trash_move(item, crate::trash::system)?;
            }
            return Ok(serde_json::json!({"moved":accepted}));
        }
        Request::CommandList { chat } => return authorized(&window, &chat)?.list(&chat),
        Request::CommandReveal {
            chat,
            epoch,
            file,
            path,
        } => {
            let commands = authorized(&window, &chat)?;
            // `path` is one item of the folder, exactly. `file` is a name as a reply wrote it.
            let (item, workspace) = match (path, file) {
                (Some(path), _) => (Some(commands.linked_entry(&chat, &epoch, &path)?), false),
                (None, Some(name)) => commands.linked_item(&chat, &epoch, &name)?,
                (None, None) => (Some(commands.linked_directory(&chat, &epoch)?), false),
            };
            let shown = item.is_some();
            if let Some(item) = item {
                // Reveal, never launch an item that the OS treats as a package.
                app.opener()
                    .reveal_item_in_dir(item)
                    .map_err(|_| "Could not show this in the file manager.".to_owned())?;
            }
            return Ok(serde_json::json!({"shown":shown, "workspace":workspace}));
        }
        Request::CommandRead {
            chat,
            epoch,
            turn,
            allow,
            remember,
        } => {
            authorized(&window, &chat)?.decide_read(&chat, &epoch, turn, allow, remember)?;
        }
        Request::CommandPick { chat, epoch } => {
            let current = authorized(&window, &chat)?.picker_start(&chat, &epoch)?;
            let selected = window
                .dialog()
                .file()
                .set_title("Choose a folder for this conversation")
                .set_directory(current)
                .blocking_pick_folder();
            if let Some(path) = selected {
                let path = path.into_path().map_err(|e| e.to_string())?;
                return authorized(&window, &chat)?.picked(&chat, &epoch, &path);
            }
        }
        Request::CommandFolders {
            chat,
            epoch,
            project,
        } => return authorized(&window, &chat)?.folders(&chat, &epoch, &project),
        Request::CommandKnown {
            chat,
            epoch,
            id,
            path,
        } => return authorized(&window, &chat)?.known(&chat, &epoch, &id, &path),
        Request::CommandNested { chat, epoch, path } => {
            return authorized(&window, &chat)?.nested(&chat, &epoch, &path)
        }
        Request::CommandLink { chat, epoch, token } => {
            authorized(&window, &chat)?.link(&chat, &epoch, token)?;
        }
        Request::CommandMode {
            chat,
            workspace,
            mode,
            epoch,
            allow_edits,
        } => {
            authorized(&window, &chat)?.mode(&chat, mode, &workspace, &epoch, allow_edits)?;
        }
        Request::CommandTurn {
            chat,
            target,
            epoch,
            gesture,
            message,
        } => {
            if !chat.is_empty() && chat != target {
                return Err("This conversation changed.".into());
            }
            return authorized(&window, &chat)?
                .register(target, &epoch, gesture, &message)
                .map(Value::String);
        }
        Request::CommandOutput { chat, id } => {
            return authorized(&window, &chat)?.output(&chat, &id);
        }
        Request::CommandDecide {
            chat,
            id,
            workdir,
            command,
            approve,
        } => {
            let session = authorized(&window, &chat)?;
            session.check_chat(&id, &chat)?;
            let path = app.state::<crate::Launcher>().path_env();
            session.decide(&id, &workdir, &command, approve, path)?;
        }
        Request::CommandStop { chat, id } => {
            let session = authorized(&window, &chat)?;
            session.check_chat(&id, &chat)?;
            session.stop(&id)?;
        }
        Request::CommandLatex { chat } => {
            authorized(&window, &chat)?;
            let main = app.clone();
            app.run_on_main_thread(move || crate::tex_settings(&main))
                .map_err(|e| e.to_string())?;
        }
        Request::CommandFolder { chat, id } => {
            let session = authorized(&window, &chat)?;
            session.check_chat(&id, &chat)?;
            let current = session.folder(&id, None)?;
            let selected = window
                .dialog()
                .file()
                .set_title("Choose where to run this command")
                .set_directory(current)
                .blocking_pick_folder();
            if let Some(path) = selected {
                authorized(&window, &chat)?;
                let path = path.into_path().map_err(|e| e.to_string())?;
                session.folder(&id, Some(&path))?;
            }
        }
    }
    Ok(Value::Null)
}
