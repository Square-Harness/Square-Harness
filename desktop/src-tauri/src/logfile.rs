//! The harness log: private (0600), rotated at 5 MB with 3 old files kept, credentials,
//! authorization codes and workspace pairing URLs redacted, and the last lines kept in memory
//! for the crash page.
use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::Mutex;

const ROTATE_BYTES: u64 = 5 * 1024 * 1024;
const KEEP: usize = 3;
const TAIL_LINES: usize = 40;

pub struct Log {
    path: PathBuf,
    inner: Mutex<Inner>,
}

struct Inner {
    file: Option<File>,
    written: u64,
    tail: VecDeque<String>,
}

impl Log {
    pub fn new(path: PathBuf) -> Log {
        Log {
            path,
            inner: Mutex::new(Inner {
                file: None,
                written: 0,
                tail: VecDeque::new(),
            }),
        }
    }

    pub fn path(&self) -> &PathBuf {
        &self.path
    }

    /// Append one line, after redacting secrets, authorization codes and pairing tokens.
    pub fn line(&self, text: &str) {
        let clean = redact(text);
        let mut inner = self.inner.lock().unwrap();
        if inner.tail.len() == TAIL_LINES {
            inner.tail.pop_front();
        }
        inner.tail.push_back(clean.clone());
        if inner.file.is_none() || inner.written >= ROTATE_BYTES {
            inner.file = self.open(inner.written >= ROTATE_BYTES).ok();
            inner.written = inner
                .file
                .as_ref()
                .and_then(|f| f.metadata().ok())
                .map(|m| m.len())
                .unwrap_or(0);
        }
        if let Some(file) = inner.file.as_mut() {
            if writeln!(file, "{clean}").is_ok() {
                inner.written += clean.len() as u64 + 1;
            }
        }
    }

    pub fn tail(&self) -> Vec<String> {
        self.inner.lock().unwrap().tail.iter().cloned().collect()
    }

    pub fn clear_tail(&self) {
        self.inner.lock().unwrap().tail.clear();
    }

    fn open(&self, rotate: bool) -> std::io::Result<File> {
        if let Some(parent) = self.path.parent() {
            crate::settings::private_dir(parent)?;
        }
        let size = fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0);
        if rotate || size >= ROTATE_BYTES {
            for index in (1..KEEP).rev() {
                let _ = fs::rename(self.rotated(index), self.rotated(index + 1));
            }
            let _ = fs::rename(&self.path, self.rotated(1));
        }
        OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&self.path)
    }

    fn rotated(&self, index: usize) -> PathBuf {
        let mut name = self.path.clone().into_os_string();
        name.push(format!(".{index}"));
        PathBuf::from(name)
    }
}

fn is_url_value_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~' | '%')
}

fn redact_prefix(text: &str, prefix: &str, keep_prefix: bool) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(prefix) {
        let (before, after_start) = rest.split_at(at);
        out.push_str(before);
        let after = &after_start[prefix.len()..];
        let end = after
            .find(|c: char| !is_url_value_char(c))
            .unwrap_or(after.len());
        if end > 0 {
            if keep_prefix {
                out.push_str(prefix);
            }
            out.push_str("[redacted]");
        } else {
            out.push_str(prefix);
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

/// Redact workspace pairing tokens, OAuth authorization codes/verifiers, Bearer headers,
/// and OpenRouter API keys.
pub fn redact(text: &str) -> String {
    let mut out = text.to_string();
    for prefix in ["token=", "code=", "code_verifier=", "Bearer ", "bearer "] {
        out = redact_prefix(&out, prefix, true);
    }
    out = redact_prefix(&out, "sk-or-", false);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_codes_and_keys() {
        let line = "Open: http://127.0.0.1:8790/?token=abc_123-XYZ&code=oauth_code_99&code_verifier=ver_42 Bearer sk-or-v1-secretkey1234567890";
        let clean = redact(line);
        assert!(!clean.contains("abc_123-XYZ"));
        assert!(!clean.contains("oauth_code_99"));
        assert!(!clean.contains("ver_42"));
        assert!(!clean.contains("secretkey1234567890"));
        assert!(clean.contains("token=[redacted]"));
        assert!(clean.contains("code=[redacted]"));
        assert!(clean.contains("code_verifier=[redacted]"));
    }

    #[test]
    fn redacts_bare_openrouter_key() {
        let line = "key=sk-or-v1-0123456789abcdef0123456789abcdef";
        let clean = redact(line);
        assert_eq!(clean, "key=[redacted]");
    }
}
