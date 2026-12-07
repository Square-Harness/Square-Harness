//! The harness log: private (0600), rotated at 5 MB with 3 old files kept, session tokens
//! redacted, and the last lines kept in memory for the crash page.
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

    /// Append one line, after redacting `token=` values.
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

/// Replace the value of every `token=` parameter with `[redacted]`.
pub fn redact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("token=") {
        let (before, after) = rest.split_at(at + "token=".len());
        out.push_str(before);
        let end = after
            .find(|c: char| {
                !(c.is_ascii_alphanumeric()
                    || c == '-'
                    || c == '_'
                    || c == '.'
                    || c == '~'
                    || c == '%')
            })
            .unwrap_or(after.len());
        if end > 0 {
            out.push_str("[redacted]");
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}
