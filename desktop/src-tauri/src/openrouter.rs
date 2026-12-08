//! OpenRouter OAuth PKCE loopback sign-in and account/key inspection.
//!
//! Binds a random loopback port first, generates a fresh PKCE S256 verifier and state, launches
//! the user's browser to `https://openrouter.ai/auth`, validates the callback path and state,
//! and exchanges the one-use authorization code over HTTPS through `python -m mathagent.desktop_launch`
//! (stdin/stdout JSON only, honoring the app's CA certificate configuration).
use crate::contract::LaunchContract;
use crate::settings::{OpenRouterInfo, Paths};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use url::Url;

const AUTH_BASE: &str = "https://openrouter.ai/auth";
const HELPER_TIMEOUT: Duration = Duration::from_secs(45);
pub const OAUTH_TIMEOUT: Duration = Duration::from_secs(300);

pub const VALID_EXPIRATIONS: &[&str] = &[
    "1-hour", "1-day", "7-days", "30-days", "90-days", "180-days", "1-year", "never",
];

pub struct PkceRequest {
    pub verifier: String,
    pub challenge: String,
    pub state: String,
}

pub struct PreparedOAuth {
    pub listener: TcpListener,
    pub auth_url: Url,
    pub pkce: PkceRequest,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CallbackError {
    Cancelled,
    Timeout,
    BadState,
    MissingCode,
    Refused(String),
    Io(String),
}

impl std::fmt::Display for CallbackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CallbackError::Cancelled => write!(f, "OpenRouter sign-in was cancelled."),
            CallbackError::Timeout => write!(
                f,
                "OpenRouter sign-in timed out before the browser returned. Try connecting again."
            ),
            CallbackError::BadState => write!(
                f,
                "The sign-in callback state did not match this request. Try connecting again."
            ),
            CallbackError::MissingCode => write!(
                f,
                "OpenRouter did not return an authorization code. Try connecting again."
            ),
            CallbackError::Refused(reason) => write!(f, "OpenRouter sign-in was refused: {reason}"),
            CallbackError::Io(msg) => write!(f, "Could not receive the OpenRouter callback: {msg}"),
        }
    }
}

pub fn generate_pkce() -> Result<PkceRequest, String> {
    let mut verifier_bytes = [0u8; 32];
    let mut state_bytes = [0u8; 24];
    getrandom::fill(&mut verifier_bytes)
        .map_err(|e| format!("Could not generate PKCE verifier: {e}"))?;
    getrandom::fill(&mut state_bytes)
        .map_err(|e| format!("Could not generate OAuth state: {e}"))?;
    let verifier = URL_SAFE_NO_PAD.encode(verifier_bytes);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = URL_SAFE_NO_PAD.encode(state_bytes);
    Ok(PkceRequest {
        verifier,
        challenge,
        state,
    })
}

pub fn build_auth_url(
    port: u16,
    pkce: &PkceRequest,
    limit: Option<f64>,
    expiration: Option<&str>,
) -> Result<Url, String> {
    let mut url = Url::parse(AUTH_BASE).expect("valid OpenRouter auth URL");
    // OpenRouter documents `localhost` callbacks on any port; the listener stays bound to
    // 127.0.0.1, which browsers reach for `localhost`.
    let callback_url = format!("http://localhost:{port}/callback");
    {
        let mut pairs = url.query_pairs_mut();
        pairs
            .append_pair("callback_url", &callback_url)
            .append_pair("code_challenge", &pkce.challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &pkce.state)
            .append_pair("key_label", "Square Harness");
        if let Some(amount) = limit {
            if !amount.is_finite() || amount <= 0.0 || amount >= 1_000_000.0 {
                return Err("Spending limit must be a positive amount below 1,000,000 USD.".into());
            }
            let formatted = if (amount.fract()).abs() < 1e-9 {
                format!("{}", amount as u64)
            } else {
                format!("{amount:.2}")
            };
            pairs.append_pair("limit", &formatted);
        }
        if let Some(exp) = expiration {
            if !VALID_EXPIRATIONS.contains(&exp) {
                return Err(format!("Unsupported key lifetime: {exp}"));
            }
            pairs.append_pair("expiration", exp);
        }
    }
    Ok(url)
}

/// Bind a random loopback port first, then build the PKCE authorization URL.
pub fn prepare_oauth(
    limit: Option<f64>,
    expiration: Option<&str>,
) -> Result<PreparedOAuth, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("Could not open a local callback listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not inspect callback port: {e}"))?
        .port();
    let pkce = generate_pkce()?;
    let auth_url = build_auth_url(port, &pkce, limit, expiration)?;
    Ok(PreparedOAuth {
        listener,
        auth_url,
        pkce,
    })
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn write_html(stream: &mut TcpStream, status: &str, title: &str, body: &str) {
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <title>{title}</title>\
         <style>body{{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#1f2328}}\
         h1{{font-size:1.3rem}}</style></head>\
         <body><h1>{title}</h1><p>{body}</p></body></html>"
    );
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{html}",
        html.len()
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

enum RequestOutcome {
    Ignore,
    Complete(Result<String, CallbackError>),
}

/// The request head (up to the blank line, at most 8 KiB). On macOS an accepted socket inherits
/// the listener's non-blocking mode, so blocking reads with a timeout are set first: otherwise a
/// browser whose request had not arrived yet would be dropped without an answer.
fn read_head(stream: &mut TcpStream) -> Option<Vec<u8>> {
    stream.set_nonblocking(false).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let mut head = Vec::new();
    let mut buf = [0u8; 2048];
    while head.len() < 8192 && !head.windows(4).any(|w| w == b"\r\n\r\n") {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => head.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    (!head.is_empty()).then_some(head)
}

/// Answer, then close without a reset: say we are done writing and drain what the browser
/// still sends (a reset can make it show an error instead of the page).
fn finish(mut stream: TcpStream) {
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let mut buf = [0u8; 1024];
    while matches!(stream.read(&mut buf), Ok(n) if n > 0) {}
}

fn handle_callback_connection(mut stream: TcpStream, expected_state: &str) -> RequestOutcome {
    let outcome = answer_callback(&mut stream, expected_state);
    finish(stream);
    outcome
}

fn answer_callback(stream: &mut TcpStream, expected_state: &str) -> RequestOutcome {
    let Some(buf) = read_head(stream) else {
        return RequestOutcome::Ignore;
    };
    let head = String::from_utf8_lossy(&buf);
    let Some(first_line) = head.lines().next() else {
        return RequestOutcome::Ignore;
    };
    let mut parts = first_line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
        return RequestOutcome::Ignore;
    };
    if method != "GET" {
        write_html(
            stream,
            "405 Method Not Allowed",
            "Method not allowed",
            "This local callback accepts GET requests only.",
        );
        return RequestOutcome::Ignore;
    }
    let Ok(parsed) = Url::parse(&format!("http://127.0.0.1{target}")) else {
        write_html(
            stream,
            "400 Bad Request",
            "Invalid request",
            "Could not parse the callback URL.",
        );
        return RequestOutcome::Ignore;
    };
    if parsed.path() != "/callback" {
        write_html(
            stream,
            "404 Not Found",
            "Not found",
            "Waiting for the OpenRouter sign-in callback.",
        );
        return RequestOutcome::Ignore;
    }
    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut error: Option<String> = None;
    let mut error_description: Option<String> = None;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            "error_description" => error_description = Some(v.into_owned()),
            _ => {}
        }
    }
    if let Some(err) = error {
        let detail = error_description.unwrap_or(err);
        write_html(
            stream,
            "200 OK",
            "Sign-in cancelled",
            "OpenRouter did not authorize Square Harness. You can close this tab and return to the app.",
        );
        return RequestOutcome::Complete(Err(CallbackError::Refused(detail)));
    }
    let state_ok = state
        .as_deref()
        .is_some_and(|s| constant_time_eq(s.as_bytes(), expected_state.as_bytes()));
    if !state_ok {
        write_html(
            stream,
            "400 Bad Request",
            "Sign-in could not be verified",
            "The sign-in state did not match. Close this tab and try connecting again from Square Harness.",
        );
        return RequestOutcome::Complete(Err(CallbackError::BadState));
    }
    let Some(code) = code.filter(|c| !c.trim().is_empty()) else {
        write_html(
            stream,
            "400 Bad Request",
            "Missing authorization code",
            "OpenRouter did not include an authorization code. Close this tab and try connecting again.",
        );
        return RequestOutcome::Complete(Err(CallbackError::MissingCode));
    };
    write_html(
        stream,
        "200 OK",
        "Connected to Square Harness",
        "Authorization received. You can close this tab and return to Square Harness.",
    );
    RequestOutcome::Complete(Ok(code))
}

/// Wait for one valid callback on the bound loopback listener, ignoring unrelated requests
/// (such as `/favicon.ico`), and close the listener as soon as a result, cancel or timeout occurs.
pub fn wait_for_callback(
    listener: TcpListener,
    expected_state: &str,
    cancel: &Arc<AtomicBool>,
    timeout: Duration,
) -> Result<String, CallbackError> {
    listener
        .set_nonblocking(true)
        .map_err(|e| CallbackError::Io(e.to_string()))?;
    let started = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(CallbackError::Cancelled);
        }
        if started.elapsed() >= timeout {
            return Err(CallbackError::Timeout);
        }
        match listener.accept() {
            Ok((stream, _addr)) => {
                if let RequestOutcome::Complete(outcome) =
                    handle_callback_connection(stream, expected_state)
                {
                    return outcome;
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(CallbackError::Io(e.to_string())),
        }
    }
}

#[derive(Deserialize)]
struct HelperReply {
    ok: bool,
    key: Option<String>,
    info: Option<OpenRouterInfo>,
    error: Option<String>,
}

fn invoke_helper(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    payload: serde_json::Value,
) -> Result<HelperReply, String> {
    let interpreter = paths.interpreter();
    if !interpreter.is_file() {
        return Err(format!(
            "The bundled Python is missing ({}). In a development checkout, run cargo xtask python <target> from desktop/.",
            interpreter.display()
        ));
    }
    let contract = LaunchContract::load(&paths.launch_contract())?;
    let mut command = Command::new(&interpreter);
    command
        .args(["-I", "-B", "-m", "mathagent.desktop_launch"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in contract.scrubbed_vars() {
        command.env_remove(name);
    }
    command.env("PATH", path_env);
    if let Some(file) = ssl_cert_file {
        command.env("SSL_CERT_FILE", file);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start the bundled Python helper: {e}"))?;
    let request = payload.to_string();
    drop(payload);
    {
        let mut stdin = child.stdin.take().expect("piped stdin");
        stdin
            .write_all(request.as_bytes())
            .map_err(|e| format!("Could not send request to OpenRouter helper: {e}"))?;
    }
    drop(request);
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < HELPER_TIMEOUT => {
                std::thread::sleep(Duration::from_millis(50));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(
                    "OpenRouter did not answer in time. Check your network and try again.".into(),
                );
            }
        }
    };
    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some(mut out) = child.stdout.take() {
        let _ = out.read_to_string(&mut stdout);
    }
    if let Some(mut err) = child.stderr.take() {
        let _ = err.read_to_string(&mut stderr);
    }
    let reply: HelperReply = serde_json::from_str(stdout.trim()).map_err(|_| {
        let detail = crate::logfile::redact(stderr.lines().last().unwrap_or("no output"));
        format!("The OpenRouter helper failed ({status}): {detail}")
    })?;
    if !reply.ok {
        return Err(reply
            .error
            .unwrap_or_else(|| "OpenRouter rejected the request.".into()));
    }
    Ok(reply)
}

pub fn exchange_code(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    code: &str,
    verifier: &str,
) -> Result<(String, OpenRouterInfo), String> {
    let reply = invoke_helper(
        paths,
        path_env,
        ssl_cert_file,
        serde_json::json!({
            "action": "exchange",
            "code": code,
            "code_verifier": verifier,
        }),
    )?;
    let key = reply
        .key
        .ok_or_else(|| "OpenRouter did not return an API key.".to_string())?;
    let info = reply.info.unwrap_or_default();
    Ok((key, info))
}

pub fn validate_key(
    paths: &Paths,
    path_env: &str,
    ssl_cert_file: Option<PathBuf>,
    key: &str,
) -> Result<OpenRouterInfo, String> {
    let reply = invoke_helper(
        paths,
        path_env,
        ssl_cert_file,
        serde_json::json!({
            "action": "key-info",
            "key": key.trim(),
        }),
    )?;
    Ok(reply.info.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn send_http(port: u16, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut out = String::new();
        stream.read_to_string(&mut out).unwrap();
        out
    }

    #[test]
    fn pkce_challenge_and_auth_url_follow_openrouter_contract() {
        let prepared = prepare_oauth(Some(10.0), Some("90-days")).unwrap();
        let port = prepared.listener.local_addr().unwrap().port();
        assert!(prepared.pkce.verifier.len() >= 43);
        let expected_challenge =
            URL_SAFE_NO_PAD.encode(Sha256::digest(prepared.pkce.verifier.as_bytes()));
        assert_eq!(prepared.pkce.challenge, expected_challenge);

        let pairs: std::collections::BTreeMap<_, _> = prepared
            .auth_url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert_eq!(
            pairs.get("callback_url").map(String::as_str),
            Some(format!("http://localhost:{port}/callback").as_str())
        );
        assert_eq!(
            pairs.get("code_challenge_method").map(String::as_str),
            Some("S256")
        );
        assert_eq!(pairs.get("code_challenge"), Some(&prepared.pkce.challenge));
        assert_eq!(pairs.get("state"), Some(&prepared.pkce.state));
        assert_eq!(pairs.get("limit").map(String::as_str), Some("10"));
        assert_eq!(pairs.get("expiration").map(String::as_str), Some("90-days"));
    }

    #[test]
    fn callback_ignores_unrelated_paths_then_accepts_valid_code_and_closes() {
        let prepared = prepare_oauth(Some(10.0), Some("90-days")).unwrap();
        let port = prepared.listener.local_addr().unwrap().port();
        let state = prepared.pkce.state.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_bg = Arc::clone(&cancel);
        let state_bg = state.clone();
        let handle = thread::spawn(move || {
            wait_for_callback(
                prepared.listener,
                &state_bg,
                &cancel_bg,
                Duration::from_secs(5),
            )
        });

        let favicon = send_http(port, "GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(favicon.starts_with("HTTP/1.1 404 Not Found"));

        let ok = send_http(
            port,
            &format!(
                "GET /callback?code=auth_code_123&state={state} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            ),
        );
        assert!(ok.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(handle.join().unwrap(), Ok("auth_code_123".into()));
        // Listener is closed after completion.
        assert!(TcpStream::connect(("127.0.0.1", port)).is_err());
    }

    #[test]
    fn callback_rejects_bad_state_and_provider_refusal() {
        let prepared = prepare_oauth(None, None).unwrap();
        let port = prepared.listener.local_addr().unwrap().port();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_bg = Arc::clone(&cancel);
        let expected = prepared.pkce.state.clone();
        let handle = thread::spawn(move || {
            wait_for_callback(
                prepared.listener,
                &expected,
                &cancel_bg,
                Duration::from_secs(5),
            )
        });
        let resp = send_http(
            port,
            "GET /callback?code=auth_code_123&state=wrong HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        );
        assert!(resp.starts_with("HTTP/1.1 400 Bad Request"));
        assert_eq!(handle.join().unwrap(), Err(CallbackError::BadState));

        let prepared = prepare_oauth(None, None).unwrap();
        let port = prepared.listener.local_addr().unwrap().port();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_bg = Arc::clone(&cancel);
        let expected = prepared.pkce.state.clone();
        let handle = thread::spawn(move || {
            wait_for_callback(
                prepared.listener,
                &expected,
                &cancel_bg,
                Duration::from_secs(5),
            )
        });
        let resp = send_http(
            port,
            "GET /callback?error=access_denied&error_description=User+cancelled HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        );
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(
            handle.join().unwrap(),
            Err(CallbackError::Refused("User cancelled".into()))
        );
    }

    #[test]
    fn a_request_that_arrives_after_the_connection_is_still_answered() {
        // A browser may open the connection before sending its request; on macOS the accepted
        // socket starts non-blocking, which once dropped such a request without an answer.
        let prepared = prepare_oauth(None, None).unwrap();
        let port = prepared.listener.local_addr().unwrap().port();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_bg = Arc::clone(&cancel);
        let expected = prepared.pkce.state.clone();
        let state = expected.clone();
        let handle = thread::spawn(move || {
            wait_for_callback(
                prepared.listener,
                &expected,
                &cancel_bg,
                Duration::from_secs(5),
            )
        });
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        thread::sleep(Duration::from_millis(300));
        stream
            .write_all(format!("GET /callback?code=late&state={state} HTTP/1.1\r\n").as_bytes())
            .unwrap();
        thread::sleep(Duration::from_millis(100));
        stream.write_all(b"Host: localhost\r\n\r\n").unwrap();
        let mut out = String::new();
        stream.read_to_string(&mut out).unwrap();
        assert!(out.starts_with("HTTP/1.1 200 OK"), "{out}");
        assert_eq!(handle.join().unwrap(), Ok("late".to_string()));
    }

    #[test]
    fn callback_handles_cancel_and_timeout() {
        let prepared = prepare_oauth(None, None).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_bg = Arc::clone(&cancel);
        let expected = prepared.pkce.state.clone();
        let handle = thread::spawn(move || {
            wait_for_callback(
                prepared.listener,
                &expected,
                &cancel_bg,
                Duration::from_secs(5),
            )
        });
        cancel.store(true, Ordering::Relaxed);
        assert_eq!(handle.join().unwrap(), Err(CallbackError::Cancelled));

        let prepared = prepare_oauth(None, None).unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        assert_eq!(
            wait_for_callback(
                prepared.listener,
                &prepared.pkce.state,
                &cancel,
                Duration::from_millis(60),
            ),
            Err(CallbackError::Timeout)
        );
    }
}
