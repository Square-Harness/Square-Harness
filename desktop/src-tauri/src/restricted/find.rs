// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Name queries operate on the filtered directory walk itself. In particular,
//! never give system find arbitrary actions or access to a real personal tree.
use super::{count, Input, REVIEW};
use std::ffi::CString;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

pub(super) struct Query {
    pub path: PathBuf,
    min: usize,
    max: usize,
    directory: Option<bool>,
    // Whole path, ignoring case, negated, pattern.
    patterns: Vec<(bool, bool, bool, CString)>,
    separator: u8,
}

impl Query {
    pub fn parse(args: &[String]) -> Result<Self, String> {
        let (root, options) = args.split_first().ok_or(REVIEW)?;
        if root.is_empty() || root.starts_with('-') {
            return Err(REVIEW.into());
        }
        let mut query = Self {
            path: root.into(),
            min: 0,
            max: usize::MAX,
            directory: None,
            patterns: vec![],
            separator: b'\n',
        };
        let mut iter = options.iter();
        while let Some(mut flag) = iter.next() {
            if matches!(flag.as_str(), "-print" | "-print0") && iter.len() == 0 {
                if flag == "-print0" {
                    query.separator = 0;
                }
                break;
            }
            let negated = matches!(flag.as_str(), "-not" | "!");
            if negated {
                flag = iter.next().ok_or(REVIEW)?;
            }
            let value = iter.next().ok_or(REVIEW)?;
            match flag.as_str() {
                "-type"
                    if !negated
                        && query.directory.is_none()
                        && matches!(value.as_str(), "d" | "f") =>
                {
                    query.directory = Some(value == "d");
                }
                "-mindepth" | "-maxdepth" if !negated && count(value) => {
                    let depth = value.parse().map_err(|_| REVIEW)?;
                    if flag == "-mindepth" {
                        query.min = depth
                    } else {
                        query.max = depth
                    }
                }
                "-name" | "-iname" | "-path" | "-ipath" => {
                    let fold = flag.starts_with("-i");
                    let pattern = if fold {
                        value.to_lowercase()
                    } else {
                        value.clone()
                    };
                    query.patterns.push((
                        flag.ends_with("path"),
                        fold,
                        negated,
                        CString::new(pattern).map_err(|_| REVIEW)?,
                    ));
                }
                _ => {
                    return Err(
                        "This find expression requires review before running on your computer."
                            .into(),
                    )
                }
            }
        }
        Ok(query)
    }

    pub fn write(&self, input: &Input, work: &Path, cancel: &AtomicBool) -> io::Result<()> {
        let mut out = BufWriter::new(File::create_new(work.join("matches"))?);
        input.names(self.max, cancel, |rel, dir, depth| {
            if depth < self.min || self.directory.is_some_and(|d| d != dir) {
                return Ok(());
            }
            let path = if depth == 0 {
                self.path.clone()
            } else {
                self.path.join(rel)
            };
            for (full, fold, negated, pattern) in &self.patterns {
                let name = if *full {
                    path.as_os_str()
                } else {
                    path.file_name().unwrap_or(path.as_os_str())
                };
                let value = name.to_string_lossy();
                let text = CString::new(if *fold {
                    value.to_lowercase()
                } else {
                    value.into_owned()
                })?;
                let matched = unsafe { libc::fnmatch(pattern.as_ptr(), text.as_ptr(), 0) } == 0;
                if matched == *negated {
                    return Ok(());
                }
            }
            out.write_all(path.as_os_str().as_encoded_bytes())?;
            out.write_all(&[self.separator])
        })?;
        out.flush()
    }
}
