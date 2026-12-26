// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! Automatic commands never run the proposed shell script. Each accepted argv selects a
//! fixed executable and the minimum projection it needs. Only the private copy and the
//! runtime reach sqh-sandbox. Errors never fall back to executing on the host.

mod find;
mod projection;
use crate::{commands::ReadAccess, host_process};
pub(crate) use projection::{check_input, head_branch};
use projection::{relative, select, Input, Scope};
use std::fs::{self, File};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

const REVIEW: &str = "This command needs permission to run on your computer.";
const UNAVAILABLE: &str =
    "The restricted runner is unavailable. Review before running on the host.";

pub struct Plan {
    cwd: PathBuf,
    identity: (u64, u64),
    helper: PathBuf,
    program: PathBuf,
    runtime: Vec<PathBuf>,
    args: Vec<String>,
    inputs: Vec<Input>,
    find: Option<find::Query>,
    suffix: String,
}

fn system(program: &str) -> Result<PathBuf, String> {
    binary(&[&format!("/usr/bin/{program}"), &format!("/bin/{program}")])
}

fn binary(paths: &[&str]) -> Result<PathBuf, String> {
    paths
        .iter()
        .map(Path::new)
        .find(|p| p.is_file())
        .and_then(|p| p.canonicalize().ok())
        .ok_or_else(|| UNAVAILABLE.to_owned())
}

// The Python an approved command would use, to say its version. Only a system program: one installed
// in the home folder may be a script that starts another, and reads files from there. On macOS the
// system name is Apple's launcher, not a Python.
fn computer_python(program: &str, path_env: &str) -> Result<PathBuf, String> {
    crate::tex::find_on(path_env, program)
        .and_then(|path| path.canonicalize().ok())
        .filter(|path| path.starts_with("/usr/bin") && !cfg!(target_os = "macos"))
        .ok_or_else(|| REVIEW.to_owned())
}

pub(crate) fn count(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|c| c.is_ascii_digit())
}

pub(crate) fn switches(value: &str, chars: &str) -> bool {
    value
        .strip_prefix('-')
        .is_some_and(|s| !s.is_empty() && s.chars().all(|c| chars.contains(c)))
}

fn test_args(words: &[String]) -> Result<(), String> {
    let mut args = words.iter();
    while let Some(value) = args.next() {
        if switches(value, "qvfbc")
            || matches!(value.as_str(), "--verbose" | "--quiet" | "--failfast")
        {
            continue;
        }
        let target = match value.as_str() {
            "-s" | "-p" | "-t" | "-k" => args.next().ok_or(REVIEW)?,
            _ => value,
        };
        if target.is_empty() || target.starts_with('-') {
            return Err(REVIEW.to_owned());
        }
        relative(Path::new(target), true)?;
    }
    Ok(())
}

// Accept only known read-only forms. In particular no git -c, external diff, output file,
// credential context, aliases, hooks, pager, textconv or remote. Git receives a new repository
// containing only local refs, objects, index and visible working files, never .git/config.
// Names after "--" narrow a comparison: they are taken off here, before the fixed options go
// in at the end, and select among the visible files (`only`). Git never reads them.
fn git(args: &mut Vec<String>) -> Result<(Scope, Vec<PathBuf>), String> {
    let mut only = Vec::new();
    if let Some(at) = args.iter().position(|a| a == "--") {
        for name in args.split_off(at).drain(1..) {
            let path = Path::new(&name);
            relative(path, true)?;
            // Git would read a pattern or a ":" prefix as more than a name.
            if name.is_empty() || name.starts_with(':') || name.contains(['*', '?', '[', '\\']) {
                return Err(REVIEW.into());
            }
            only.push(
                path.components()
                    .filter(|c| *c != std::path::Component::CurDir)
                    .collect(),
            );
        }
        let compares = args.first().is_some_and(|a| a == "status" || a == "diff");
        if only.is_empty() || !compares {
            return Err(REVIEW.into());
        }
    }
    let (sub, options) = args.split_first().ok_or(REVIEW)?;
    let scope = match sub.as_str() {
        "status"
            if options.iter().all(|a| {
                switches(a, "sbu")
                    || matches!(
                        a.as_str(),
                        "--short"
                            | "--branch"
                            | "--porcelain"
                            | "--porcelain=v1"
                            | "--porcelain=v2"
                    )
            }) =>
        {
            Scope::Status
        }
        "diff"
            if options.iter().all(|a| {
                matches!(
                    a.as_str(),
                    "--stat"
                        | "--name-status"
                        | "--name-only"
                        | "--shortstat"
                        | "--cached"
                        | "--staged"
                        | "--check"
                        | "HEAD"
                )
            }) =>
        {
            Scope::Diff
        }
        "log" => {
            let mut opts = options.iter();
            while let Some(a) = opts.next() {
                if a == "-n" && opts.next().is_some_and(|v| count(v)) {
                    continue;
                }
                if matches!(
                    a.as_str(),
                    "--oneline" | "--graph" | "--decorate" | "--all" | "HEAD" | "--no-merges"
                ) || ["-n", "-", "--max-count="]
                    .iter()
                    .any(|p| a.strip_prefix(p).is_some_and(count))
                {
                    continue;
                }
                return Err(REVIEW.into());
            }
            Scope::History
        }
        "branch" if options.is_empty() || options == ["--show-current"] => Scope::History,
        "rev-parse"
            if options == ["HEAD"]
                || options == ["--short", "HEAD"]
                || options == ["--abbrev-ref", "HEAD"] =>
        {
            Scope::History
        }
        _ => return Err(REVIEW.into()),
    };
    if scope == Scope::Diff {
        args.extend(["--no-textconv".into(), "--no-ext-diff".into()]);
    }
    if matches!(scope, Scope::Diff | Scope::Status) {
        args.push("--no-renames".into());
    }
    args.insert(0, "--no-pager".into());
    Ok((scope, only))
}

// Resolve leading parent steps only from the verified canonical cwd. Keep
// embedded ".." unsupported: an intervening component may be a symlink.
fn operand(cwd: &Path, path: &Path) -> Result<PathBuf, String> {
    use std::path::Component;
    if path.as_os_str().is_empty() {
        return Err(REVIEW.into());
    }
    let mut parts = path.components().peekable();
    let mut base = cwd;
    while let Some(step) = parts.peek() {
        match step {
            Component::CurDir => (),
            Component::ParentDir => base = base.parent().ok_or(REVIEW)?,
            _ => break,
        }
        parts.next();
    }
    Ok(base.join(parts.collect::<PathBuf>()))
}

pub(crate) fn location<'a>(
    path: &Path,
    access: &'a ReadAccess<'_>,
) -> Result<(&'a Path, PathBuf), String> {
    for base in access.roots() {
        if let Ok(rel) = path.strip_prefix(base) {
            relative(rel, base == access.workspace())?;
            return Ok((
                base,
                if rel.as_os_str().is_empty() {
                    ".".into()
                } else {
                    rel.to_owned()
                },
            ));
        }
    }
    Err("This path is outside your workspace and home folder.".into())
}

pub(crate) fn reader(program: &str, runtime: &mut Vec<PathBuf>) -> Result<PathBuf, String> {
    let name = format!("/usr/bin/{program}");

    if program == "rg" && cfg!(target_os = "macos") && !Path::new(&name).is_file() {
        let rg = binary(&["/opt/homebrew/bin/rg", "/usr/local/bin/rg"])?;
        let prefix = ["/opt/homebrew", "/usr/local"]
            .iter()
            .find(|p| rg.starts_with(Path::new(p).join("Cellar/ripgrep")))
            .ok_or(REVIEW)?;
        let lib = Path::new(prefix).join("opt/pcre2/lib/libpcre2-8.0.dylib");
        if let Ok(path) = lib.canonicalize() {
            if !path.starts_with(Path::new(prefix).join("Cellar/pcre2")) {
                return Err(REVIEW.into());
            }
            runtime.push(path);
        }
        Ok(rg)
    } else {
        system(program)
    }
}

pub(crate) fn plan(
    words: &[String],
    access: &ReadAccess<'_>,
    cwd: &Path,
    helper: &Path,
    python: &Path,
    path_env: &str,
    piped: bool,
) -> Result<Plan, String> {
    let (program, argv) = words.split_first().ok_or(REVIEW)?;
    let (base, rel) = location(cwd, access)?;
    let mut project = base == access.workspace();
    let mut directory = projection::directory(base, &rel, access)?;
    let metadata = directory.metadata().map_err(|_| REVIEW)?;
    let mut args = argv.to_vec();
    let mut runtime = vec![];
    let mut paths = Vec::new();
    let mut scope = Scope::File;
    let mut find = None;
    let mut only = Vec::new();
    let exe = match program.as_str() {
        "pwd" if args.is_empty() || args == ["-P"] || args == ["-L"] => {
            if !piped {
                PathBuf::new()
            } else {
                args = vec!["%s\\n".into(), cwd.display().to_string()];
                system("printf")?
            }
        }
        "echo" | "true" => system(program)?,
        "find" => {
            let query = find::Query::parse(&args)?;
            let (base, rel) = location(&operand(cwd, &query.path)?, access)?;
            project = base == access.workspace();
            directory = projection::directory(base, Path::new("."), access)?;
            paths.push(rel);
            args = vec!["matches".into()];
            find = Some(query);
            scope = Scope::Listing;
            system("cat")?
        }
        "ls" | "cat" | "head" | "tail" | "wc" | "grep" | "rg" => {
            let search = matches!(program.as_str(), "grep" | "rg");
            let mut pattern = search;
            let mut positional = false;
            let mut iter = args.iter().enumerate();
            let mut operands = Vec::new();
            while let Some((index, a)) = iter.next() {
                if !positional && a == "--" {
                    positional = true;
                    continue;
                }
                if !positional && a.starts_with('-') {
                    let allowed = match program.as_str() {
                        "ls" => switches(a, "aAlhtrSdF1p"),
                        "cat" => switches(a, "nbsvET"),
                        "wc" => switches(a, "lcwm"),
                        "head" | "tail" => match a.as_str() {
                            "-n" | "-c" => iter.next().is_some_and(|(_, v)| count(v)),
                            _ => ["-n", "-c", "-"]
                                .iter()
                                .any(|p| a.strip_prefix(p).is_some_and(count)),
                        },
                        "grep" => switches(a, "inrlwEFcHvRoxh"),
                        "rg" if a == "--files" => {
                            pattern = false;
                            scope = Scope::Names;
                            true
                        }
                        "rg" if matches!(a.as_str(), "-g" | "--glob") => {
                            let (_, glob) = iter.next().ok_or(REVIEW)?;
                            relative(Path::new(glob), true)?;
                            !glob.starts_with('-')
                        }
                        "rg" => {
                            switches(a, "inlwFcvHoxsS")
                                || matches!(
                                    a.as_str(),
                                    "--line-number" | "--fixed-strings" | "--ignore-case"
                                )
                        }
                        _ => false,
                    };
                    if !allowed {
                        return Err(REVIEW.into());
                    }
                } else if pattern {
                    pattern = false;
                } else {
                    operands.push(index);
                }
            }
            if pattern {
                return Err(REVIEW.into());
            }
            if operands.iter().any(|&i| {
                let p = Path::new(&args[i]);
                p.is_absolute() || p.components().any(|c| c == std::path::Component::ParentDir)
            }) {
                let resolved = operands
                    .iter()
                    .map(|&i| operand(cwd, Path::new(&args[i])))
                    .collect::<Result<Vec<_>, _>>()?;
                // Choose one pinned root for the whole operation, even when
                // relative workspace files and home paths occur together.
                let selected = access
                    .roots()
                    .into_iter()
                    .find(|root| resolved.iter().all(|p| p.starts_with(root)))
                    .ok_or("These paths do not share an automatic read folder.")?;
                project = selected == access.workspace();
                for (i, path) in operands.into_iter().zip(resolved) {
                    let rel = path.strip_prefix(selected).map_err(|_| REVIEW)?;
                    relative(rel, project)?;
                    let rel = if rel.as_os_str().is_empty() {
                        Path::new(".")
                    } else {
                        rel
                    };
                    // Keep the new path from turning into an option.
                    args[i] = if rel == Path::new(".") {
                        ".".into()
                    } else {
                        format!("./{}", rel.display())
                    };
                    paths.push(rel.to_owned());
                }
                directory = access.open(selected)?;
            } else {
                paths.extend(operands.into_iter().map(|i| PathBuf::from(&args[i])));
            }
            if program == "ls" {
                scope = Scope::Listing;
            }
            if search && scope != Scope::Names {
                scope = Scope::Tree;
            }
            if paths.is_empty() && scope != Scope::File {
                paths.push(".".into());
            }
            if paths.is_empty() {
                return Err(REVIEW.into());
            }
            reader(program, &mut runtime)?
        }
        "git" if base == access.workspace() => {
            // Resolve one relative -C through the same pinned directories as
            // file operands. Git sees only its already projected working tree.
            if args.first().is_some_and(|s| s == "-C") {
                directory = projection::subdirectory(
                    &directory,
                    Path::new(args.get(1).ok_or(REVIEW)?),
                    &access.excluded,
                )
                .map_err(|_| REVIEW)?;
                args.drain(..2);
            }
            (scope, only) = git(&mut args)?;
            paths.push(".".into());
            if cfg!(target_os = "macos") {
                binary(&[
                    "/Library/Developer/CommandLineTools/usr/bin/git",
                    "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
                ])?
            } else {
                binary(&["/usr/bin/git"])?
            }
        }
        "python" | "python3"
            if base == access.workspace()
                && args.first().is_some_and(|a| a == "-m")
                && args
                    .get(1)
                    .is_some_and(|a| a == "unittest" || a == "pytest") =>
        {
            test_args(&args[2..])?;
            let prefix = python.parent().and_then(Path::parent).ok_or(UNAVAILABLE)?;
            if !python.is_file() || !python.is_absolute() || !prefix.ends_with("python") {
                return Err(UNAVAILABLE.into());
            }
            if args[1] == "pytest" && !prefix.join("lib/python3.12/site-packages/pytest").is_dir() {
                return Err(
                    "The bundled Python lacks pytest. Review before using your host installation."
                        .into(),
                );
            }
            runtime.push(prefix.to_owned());
            scope = Scope::Tree;
            paths.push(".".into());
            python.to_owned()
        }
        "python" | "python3" if args == ["--version"] || args == ["-V"] => {
            computer_python(program, path_env)?
        }
        _ => return Err(REVIEW.into()),
    };
    if !exe.as_os_str().is_empty() {
        if !helper.is_absolute() || !helper.is_file() {
            return Err(UNAVAILABLE.into());
        }
        runtime.push(exe.clone());
    }
    let inputs = paths
        .into_iter()
        .map(|path| select(&directory, path, scope, project, &access.excluded, &only))
        .collect::<Result<_, _>>()?;
    Ok(Plan {
        cwd: cwd.to_owned(),
        identity: (metadata.dev(), metadata.ino()),
        helper: helper.to_owned(),
        program: exe,
        runtime,
        args,
        inputs,
        find,
        suffix: String::new(),
    })
}

impl Plan {
    // Only the validated, generated filter grammar may supply this suffix.
    pub(crate) fn pipe(&mut self, suffix: String, runtime: Vec<PathBuf>) {
        self.suffix = suffix;
        self.runtime.extend(runtime);
        self.runtime.push(PathBuf::from("/bin/sh"));
    }

    pub fn scope_note(&self) -> &'static str {
        if self.program.file_name().is_some_and(|name| name == "git") {
            "Git inspected a filtered copy. Excluded files and links may have changes even if the result is empty."
        } else if self.args == ["--version"] || self.args == ["-V"] {
            "The version of the Python on your computer. Automatic tests use the one that comes with Square."
        } else if self.program.as_os_str().is_empty() {
            "Reported the working directory without starting a shell."
        } else {
            "Filtered folders. Links and common credential filenames are omitted. File arguments may be folder-relative."
        }
    }

    /// The folder checked again at launch must match the directory from
    /// which the read descriptors were obtained, even if its path was reused.
    pub fn validate_folder(&self, folder: &File) -> Result<(), String> {
        let current = folder.metadata().map_err(|e| e.to_string())?;
        if self.identity != (current.dev(), current.ino()) {
            return Err("The working folder changed. Request the command again.".into());
        }
        Ok(())
    }

    pub fn run(
        mut self,
        cancel: &AtomicBool,
        output: impl Fn(&str, &[u8]) + Sync,
    ) -> Result<i32, String> {
        if cancel.load(Ordering::Acquire) {
            return Err("Command cancelled.".into());
        }
        if self.program.as_os_str().is_empty() {
            output("stdout", format!("{}\n", self.cwd.display()).as_bytes());
            return Ok(0);
        }
        let scratch = tempfile::Builder::new()
            .prefix(".square-command-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .map_err(|e| e.to_string())?;
        let work = scratch.path().join("work");
        fs::create_dir(&work).map_err(|e| e.to_string())?;
        let program = |piped: bool| {
            let mut command = Command::new(&self.helper);
            command
                .env_clear()
                .current_dir(scratch.path())
                .arg("command")
                .arg("--scratch")
                .arg(scratch.path());
            for path in &self.runtime {
                command.arg("--read").arg(path);
            }
            command.arg("--");
            if piped {
                // The source is always argv, even inside a pipeline. The shell
                // sees only the fixed operator and quoted, validated filters.
                command
                    .arg("/bin/sh")
                    .arg("-c")
                    .arg(format!("\"$@\"{}", self.suffix))
                    .arg("pipeline");
            }
            command.arg(&self.program);
            command
        };
        let projection_error = |context: &str, e: std::io::Error| {
            if e.kind() == std::io::ErrorKind::Interrupted && cancel.load(Ordering::Acquire) {
                "Command cancelled.".to_owned()
            } else {
                format!("{context}: {e}")
            }
        };
        for input in self.inputs {
            if let Some(query) = &self.find {
                query
                    .write(&input, &work, cancel)
                    .map_err(|e| projection_error("Cannot search the selected folder", e))?;
                continue;
            }
            input
                .project(&work, cancel, &mut self.args)
                .map_err(|e| projection_error("Cannot prepare the isolated workspace", e))?;
            if input.compares_files() {
                // A missing entry in the filtered copy may just be private. Keep
                // the index listing internal and check each deletion in the original.
                let names = Mutex::new(Vec::new());
                // A staged deletion is already gone from the index. Compare
                // HEAD as well, without inferring rename pairs across private paths.
                for args in [
                    &["ls-files", "--deleted", "-z"][..],
                    &[
                        "diff",
                        "--cached",
                        "--name-only",
                        "--diff-filter=D",
                        "--no-renames",
                        "--no-ext-diff",
                        "--no-textconv",
                        "-z",
                    ],
                ] {
                    let mut query = program(false);
                    query.arg("--no-pager").args(args);
                    let code = host_process::run_process(query, cancel, |stream, bytes| {
                        if stream == "stdout" {
                            names.lock().unwrap().extend_from_slice(bytes);
                        }
                    })?;
                    if code != 0 {
                        return Err(
                            "Cannot compare files in this repository's isolated Git index.".into(),
                        );
                    }
                }
                input.add_deleted(&names.into_inner().unwrap(), &mut self.args)?;
            }
        }
        let mut command = program(!self.suffix.is_empty());
        command.args(self.args);
        host_process::run_process(command, cancel, output)
    }
}
