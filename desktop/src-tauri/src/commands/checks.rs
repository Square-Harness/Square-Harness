// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Fingerprint only the paths observed by the live source reader or a write
//! receipt. Matching samples never imply that the whole checkout was tested.
use super::{Folder, Target};
use crate::restricted::check_input;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read};
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, PartialEq)]
struct Stamp {
    identity: (u64, u64),
    bytes: u64,
    mode: u32,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl Stamp {
    fn read(file: &File) -> io::Result<Self> {
        let m = file.metadata()?;
        if !m.is_file() || m.nlink() != 1 {
            return Err(io::Error::other("Unsupported check input."));
        }
        Ok(Self {
            identity: (m.dev(), m.ino()),
            bytes: m.len(),
            mode: m.mode(),
            modified: (m.mtime(), m.mtime_nsec()),
            changed: (m.ctime(), m.ctime_nsec()),
        })
    }

    fn at(root: &File, path: &str) -> io::Result<Option<Self>> {
        check_input(root, Path::new(path))?
            .as_ref()
            .map(Self::read)
            .transpose()
    }
}

// Ordinary commands get local activity indicators only. Do not rehash every
// source file for each command or retain these stamps after the process exits.
#[derive(Default)]
pub(super) struct Activity(Vec<(String, Option<Stamp>)>);

impl Activity {
    pub(super) fn capture(
        root: &Folder,
        paths: Vec<String>,
        interrupted: impl Fn() -> bool,
    ) -> Self {
        let mut activity = Self::default();
        if paths.is_empty() {
            return activity;
        }
        let Ok(file) = root.open() else {
            return activity;
        };
        for path in paths {
            if interrupted() {
                return Self::default();
            }
            let target = Target {
                path,
                kind: "file".into(),
            };
            if target.valid() {
                if let Ok(stamp) = Stamp::at(&file, &target.path) {
                    activity.0.push((target.path, stamp));
                }
            }
        }
        activity
    }

    pub(super) fn finish(
        self,
        root: &Folder,
        workdir: &Folder,
        revoked: &AtomicBool,
    ) -> Vec<String> {
        if self.0.is_empty() || revoked.load(Ordering::Acquire) || workdir.open().is_err() {
            return vec![];
        }
        let Ok(file) = root.open() else { return vec![] };
        self.0
            .into_iter()
            .take_while(|_| !revoked.load(Ordering::Acquire))
            .filter_map(|(path, before)| (Stamp::at(&file, &path).ok()? != before).then_some(path))
            .collect()
    }
}

#[derive(Clone)]
enum Version {
    Missing,
    File(Stamp, String),
}

impl Version {
    fn read(
        root: &File,
        path: &str,
        initial: Option<&Version>,
        cache: bool,
        interrupted: &impl Fn() -> bool,
    ) -> io::Result<Option<Self>> {
        let unknown = || io::Error::other("Check input could not be verified.");
        if interrupted() {
            return Err(unknown());
        }
        let Some(mut file) = check_input(root, Path::new(path))? else {
            return Ok(Some(Self::Missing));
        };
        let stamp = Stamp::read(&file)?;
        // Polling a completed job reuses unchanged digests. Both ends of
        // the actual run are always hashed independently.
        match initial {
            // None in the result means the file demonstrably changed. Do
            // not hash new data after a change in size or executable mode.
            Some(Self::Missing) => return Ok(None),
            Some(Self::File(old, _)) if stamp.bytes != old.bytes || stamp.mode != old.mode => {
                return Ok(None)
            }
            Some(Self::File(old, digest)) if cache && old == &stamp => {
                return Ok(Some(Self::File(stamp, digest.clone())));
            }
            _ => {}
        }
        let mut hash = Sha256::new();
        let mut remaining = stamp.bytes;
        let mut buffer = [0; 16 * 1024];
        while remaining != 0 {
            if interrupted() {
                return Err(unknown());
            }
            let size = remaining.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..size])?;
            hash.update(&buffer[..size]);
            remaining -= size as u64;
        }
        let current = check_input(root, Path::new(path))?.ok_or_else(unknown)?;
        if stamp != Stamp::read(&current)? || stamp != Stamp::read(&file)? {
            return Err(unknown());
        }
        Ok(Some(Self::File(
            stamp,
            format!("sha256:{:x}", hash.finalize()),
        )))
    }

    fn digest(&self) -> Option<&str> {
        match self {
            Self::Missing => None,
            Self::File(_, digest) => Some(digest),
        }
    }
}

#[derive(Clone)]
struct Sample {
    path: String,
    initial: Option<Version>,
    state: &'static str,
}

#[derive(Clone, Default)]
pub(super) struct Evidence {
    inputs: Vec<Sample>,
    incomplete: bool,
}

impl Evidence {
    pub(super) fn changed_paths(&self) -> Vec<String> {
        self.inputs
            .iter()
            .filter(|s| s.state == "changed")
            .map(|s| s.path.clone())
            .collect()
    }

    // A worker can finish while the native card is checking an input. An
    // older snapshot must not undo a change already observed by either.
    pub(super) fn merge(&mut self, current: Self) {
        for (sample, next) in self.inputs.iter_mut().zip(current.inputs) {
            if next.state == "changed" || sample.state == "observed" {
                *sample = next;
            }
        }
    }

    pub(super) fn capture(root: &Folder, paths: &[String], interrupted: impl Fn() -> bool) -> Self {
        let mut evidence = Self::default();
        let Ok(file) = root.open() else {
            return evidence;
        };
        for path in paths {
            if interrupted() {
                return Self::default();
            }
            let target = Target {
                path: path.clone(),
                kind: "file".into(),
            };
            if !target.valid() {
                evidence.incomplete = true;
                continue;
            }
            let initial = Version::read(&file, path, None, false, &interrupted)
                .ok()
                .flatten();
            evidence.inputs.push(Sample {
                path: path.clone(),
                state: if initial.is_some() {
                    "observed"
                } else {
                    "unknown"
                },
                initial,
            });
        }
        evidence
    }

    pub(super) fn refresh(
        &mut self,
        root: &Folder,
        workdir: &Folder,
        revoked: &AtomicBool,
        cache: bool,
    ) {
        if self.inputs.is_empty() || revoked.load(Ordering::Acquire) {
            return;
        }
        let current = root.open().ok().filter(|_| workdir.open().is_ok());
        for sample in &mut self.inputs {
            // A later restore must not erase a mismatch observed at completion.
            if sample.state != "observed" {
                continue;
            }
            let old = sample.initial.as_ref();
            let next = current.as_ref().and_then(|root| {
                Version::read(root, &sample.path, old, cache, &|| {
                    revoked.load(Ordering::Acquire)
                })
                .ok()
            });
            match (old, next) {
                (Some(before), Some(Some(now))) if before.digest() == now.digest() => {
                    sample.initial = Some(now);
                }
                (Some(_), Some(_)) => sample.state = "changed",
                _ => sample.state = "unknown",
            }
        }
    }

    pub(super) fn view(&self, started: bool, revoked: bool) -> Value {
        let mut inputs = Vec::new();
        let state = if !started {
            "not_run"
        } else if revoked || self.inputs.is_empty() {
            "unknown"
        } else {
            for sample in &self.inputs {
                inputs.push(json!({
                    "path":sample.path, "state":sample.state,
                    "digest":sample.initial.as_ref().and_then(Version::digest),
                    "absent":matches!(sample.initial,Some(Version::Missing))
                }));
            }
            if self.inputs.iter().any(|s| s.state == "changed") {
                "earlier_version"
            } else if self.incomplete || self.inputs.iter().any(|s| s.state == "unknown") {
                "unknown"
            } else {
                "partial"
            }
        };
        json!({"version":1,"state":state,"inputs":inputs})
    }
}
