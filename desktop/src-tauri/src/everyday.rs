// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Validate the entire list before running anything. Each pipeline starts from
//! a filtered projection and may feed only stdin filters. The shell on the host
//! never interprets the proposal. Each sandbox receives a fresh projection.
mod parse;

use crate::restricted::{self, count, switches};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub struct Plan(Vec<(&'static str, restricted::Plan)>);

/// The network operations have their own policy. Only pass literal sequences,
/// without pipes, control flow, redirection or home directory expansion.
pub fn sequence(script: &str) -> Option<Vec<Vec<String>>> {
    parse::stages(script, false)?
        .into_iter()
        .map(|s| (s.before == ";" && !s.quiet).then_some(s.words))
        .collect()
}

fn filter(name: &str, args: &[String]) -> bool {
    match name {
        "head" | "tail" => match args {
            [] => true,
            [n] => ["-n", "-c", "-"]
                .iter()
                .any(|p| n.strip_prefix(p).is_some_and(count)),
            [flag, n] => matches!(flag.as_str(), "-n" | "-c") && count(n),
            _ => false,
        },
        "wc" => args.iter().all(|v| switches(v, "lcwm")),
        "sort" => args.iter().all(|v| switches(v, "bdfghinruV")),
        "uniq" => args.iter().all(|v| switches(v, "cdiu")),
        "cat" => args.iter().all(|v| switches(v, "nbsvET")),
        "grep" | "rg" => {
            // The final pattern cannot turn into a filename, option or
            // recursive search. The only input to a filter is the pipe.
            let Some((pattern, opts)) = args.split_last() else {
                return false;
            };
            let flags = opts.strip_suffix(&["--".into()]).unwrap_or(opts);
            (!pattern.starts_with('-') || flags.len() < opts.len())
                && flags.iter().all(|v| {
                    switches(
                        v,
                        if name == "grep" {
                            "inwEFcHvoxh"
                        } else {
                            "inwFcvHoxsS"
                        },
                    )
                })
        }
        _ => false,
    }
}

fn append_filter(
    suffix: &mut String,
    runtime: &mut Vec<PathBuf>,
    words: &[String],
) -> Result<(), String> {
    let (name, args) = words.split_first().ok_or("Missing filter.")?;
    if !filter(name, args) {
        return Err("This pipeline needs permission to run on your computer.".into());
    }
    let exe = restricted::reader(name, runtime)?;
    suffix.push_str(" | ");
    // Reconstruct from tokens, never from unparsed spans of the request.
    for value in std::iter::once(exe.to_str().ok_or("Invalid filter path.")?)
        .chain(args.iter().map(String::as_str))
    {
        suffix.push('\'');
        suffix.push_str(&value.replace('\'', "'\\''"));
        suffix.push_str("' ");
    }
    runtime.push(exe);
    Ok(())
}

pub fn plan(
    script: &str,
    access: &crate::commands::ReadAccess<'_>,
    cwd: &Path,
    helper: &Path,
    python: &Path,
    path_env: &str,
) -> Result<Plan, String> {
    let mut stages = parse::stages(script, true)
        .ok_or("This script requires the full shell. Review all steps before running.")?
        .into_iter()
        .peekable();
    let mut result = Vec::new();
    while let Some(stage) = stages.next() {
        let piping = stage.quiet || stages.peek().is_some_and(|s| s.before == "|");
        let mut op = restricted::plan(&stage.words, access, cwd, helper, python, path_env, piping)?;
        if piping {
            let mut suffix = String::new();
            let mut runtime = vec![];
            if stage.quiet {
                suffix.push_str(" 2>/dev/null")
            }
            while let Some(next) = stages.next_if(|s| s.before == "|") {
                append_filter(&mut suffix, &mut runtime, &next.words)?;
                if next.quiet {
                    suffix.push_str(" 2>/dev/null")
                }
            }
            op.pipe(suffix, runtime);
        }
        result.push((stage.before, op));
    }
    Ok(Plan(result))
}

impl Plan {
    pub fn scope_note(&self) -> &'static str {
        if self.0.len() == 1 {
            self.0[0].1.scope_note()
        } else {
            "Filtered folders. Links and common credential filenames are omitted. Git results can be incomplete."
        }
    }

    pub fn validate_folder(&self, folder: &File) -> Result<(), String> {
        for (_, op) in &self.0 {
            op.validate_folder(folder)?
        }
        Ok(())
    }

    pub fn run(
        self,
        cancel: &AtomicBool,
        output: impl Fn(&str, &[u8]) + Sync,
    ) -> Result<i32, String> {
        let mut code = 0;
        for (before, op) in self.0 {
            if cancel.load(Ordering::Acquire) {
                return Err("Command cancelled.".into());
            }
            if (before == "&&" && code != 0) || (before == "||" && code == 0) {
                continue;
            }
            code = op.run(cancel, &output)?;
        }
        Ok(code)
    }
}
