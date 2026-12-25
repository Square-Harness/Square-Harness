// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

//! The user's own Git, for the linked folder. Every command line is written here. The runtime names a reading, or gives
//! back the ticket of one real click, with what it saw of the files that the click names. It cannot name a command.
//!
//! A repository can choose programs that Git runs: hooks, filters, a signing program. None runs before the user turned
//! Git on for the folder. They are asked again once its settings or anything in its folder of hooks changed (`programs`).
//! What those programs call elsewhere, such as a script of the project or a command of the PATH, is not watched.
//!
//! Git can take as long as a hook does, so each operation has its own thread. The runtime polls for its answer, and the
//! socket stays free for the saves and the approvals.
use super::{now_ms, permissions, Binding, Commands, Folder, Request, Session};
use crate::{host_process, settings, trash};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Seek, Write};
use std::ffi::OsStr;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

const TURN_ON: &str = "Turn on Git for this folder first.";
const CHANGED: &str = "This changed since it was shown. Nothing was done to it.";
const LOCKED: &str = "Another program is using this repository, or one stopped while it did. Square never removes its index.lock. Nothing was changed.";
const RUNNING: &str = "Square is still running Git in this repository. Wait for it to end, or stop it.";
const OTHERS: &str = "The settings or the programs of this repository changed since this was shown. Look again before you turn on Git.";
const STOPPED: &str = "Stopped.";
const UNNAMED: &str = "This folder’s .git leads to a repository that does not name it back. Use Git in a terminal here.";

/// What one click asks for. The bridge took these values as it saw the click. Any other verb or option is refused.
#[derive(Deserialize)]
#[serde(tag = "verb", rename_all = "snake_case", deny_unknown_fields)]
enum Act {
    /// For the settings and the programs that the question was about (`Work::programs`).
    GitTrust {
        programs: Option<String>,
    },
    GitStop {},
    GitStage {
        items: Vec<Item>,
    },
    GitUnstage {
        items: Vec<Item>,
    },
    GitDiscard {
        items: Vec<Item>,
    },
    /// Give back texts that a discard replaced. The runtime does it (square_git_write.py): Git takes no part.
    GitUndo {
        #[serde(rename = "operations")]
        _operations: Vec<String>,
    },
    GitCommit {
        index: String,
        message: String,
        all: Option<Vec<Item>>,
    },
    /// Never over a work that is not committed: Git refuses, and nothing here forces it.
    GitSwitch {
        branch: String,
    },
    /// At the commit that was shown. `None`: before the first one.
    GitBranch {
        branch: String,
        head: Option<String>,
    },
    /// `pushed`: the user was told that a server has this commit already.
    GitAmend {
        index: String,
        message: String,
        pushed: bool,
    },
    /// Take the last commit off the branch. The index and the files keep all it held.
    GitUncommit {
        index: String,
        pushed: bool,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    path: String,
    #[serde(rename = "digest")]
    _digest: String, // compared by the runtime, which computed it
    /// One change of this file, alone in its request. `None`: all of the file.
    #[serde(default)]
    change: Option<Change>,
}

/// Lines counted from 0, the last left out, in each of the two versions that were shown.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    before: (usize, usize),
    after: (usize, usize),
}

struct Ticket {
    chat: String,
    epoch: String,
    folder: Folder,
    act: Act,
}

#[derive(Default)]
struct Progress {
    repository: Option<PathBuf>,
    /// `Some(true)` for what can last as long as a hook: a commit, another branch. Another write waits for `Some(false)`.
    writing: Option<bool>,
    since: u128,
    output: Tail,
    answer: Option<Result<Value, String>>,
}

/// The end of what programs print, `limit` bytes of it at most: a hook or a filter can print without end.
#[derive(Default)]
struct Tail {
    kept: VecDeque<u8>,
    limit: usize,
    cut: bool,
}

impl Tail {
    fn new(limit: usize) -> Self {
        Self { limit, ..Default::default() }
    }

    fn add(&mut self, data: &[u8]) {
        let excess = (self.kept.len() + data.len()).saturating_sub(self.limit);
        self.cut |= excess > 0;
        self.kept.drain(..excess.min(self.kept.len()));
        self.kept.extend(&data[data.len() - data.len().min(self.limit)..]);
    }

    fn join(&mut self, other: &Tail) {
        self.cut |= other.cut;
        let (first, second) = other.kept.as_slices();
        self.add(first);
        self.add(second);
    }

    fn text(&self) -> String {
        let (first, second) = self.kept.as_slices();
        String::from_utf8_lossy(&[first, second].concat()).into_owned()
    }
}

struct Job {
    chat: String,
    cancel: AtomicBool,
    progress: Mutex<Progress>,
}

/// In memory only. What is saved is what the user turned on (`Grant`).
#[derive(Default)]
pub(super) struct State {
    tickets: HashMap<String, Ticket>,
    jobs: HashMap<String, Arc<Job>>,
}

impl State {
    pub(super) fn stop(&self) {
        for job in self.jobs.values() {
            job.cancel.store(true, Ordering::Release);
        }
    }
}

/// The user turned Git on for this very folder, with these programs. One owner-only file per folder.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    folder: Folder,
    programs: String,
}

fn grant(profile: &Path, folder: &Folder) -> Result<PathBuf, String> {
    Ok(profile.join(format!("git-v1-{}.json", folder.key()?)))
}

/// `None`: never turned on. `Some(false)`: turned on, for other programs than these.
fn granted(profile: &Path, folder: &Folder, programs: &str) -> Option<bool> {
    let file = permissions::private_file(&grant(profile, folder).ok()?)?;
    let saved: Grant = serde_json::from_reader(file).ok()?;
    (saved.folder.key().ok()? == folder.key().ok()?).then(|| saved.programs == programs)
}

/// Turn Git off everywhere, as the other permissions are forgotten.
pub(super) fn forget(profile: &Path) -> Result<(), String> {
    let failed = |e| format!("Could not turn Git off for the linked folders: {e}");
    for entry in fs::read_dir(profile).map_err(failed)? {
        let entry = entry.map_err(failed)?;
        if entry.file_name().to_string_lossy().starts_with("git-v1-") {
            match fs::remove_file(entry.path()) {
                Err(e) if e.kind() != ErrorKind::NotFound => return Err(failed(e)),
                _ => (),
            }
        }
    }
    Ok(())
}

/// A file or a link of the folder as the runtime saw it. A change of any kind gives another date (`changed`).
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct Version {
    identity: (u64, u64),
    mode: u32,
    size: u64,
    modified: i64,
    changed: i64,
}

/// One path of the index to write, from the root of the repository, for one path that the click names.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    /// As the click names it, from the linked folder. A renamed file has an entry for each of its names.
    item: String,
    path: String,
    index: Option<(String, String)>,
    head: Option<(String, String)>,
    file: Option<Version>,
    /// To discard: the runtime writes this one, a text that it can give back (square_git_write.py).
    #[serde(default)]
    text: bool,
    /// One change to stage or unstage: the whole text it gives (base64). What it leaves alone is compared here.
    #[serde(default)]
    content: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "what", rename_all = "snake_case", deny_unknown_fields)]
enum Reading {
    /// `limit`: how much of what a filter prints is kept.
    Status {
        limit: Option<usize>,
    },
    Branches {},
    LastCommit {},
    /// An object of Git as it is kept, or as Git would write it at `path` in the folder.
    Blob {
        oid: String,
        path: Option<String>,
        limit: usize,
        /// To write the file, not to compare it: with what a filter downloads.
        #[serde(default)]
        exact: bool,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    entries: Vec<Entry>,
    /// How much of what a hook prints is kept, from its end.
    limit: usize,
    /// To change branch: the files with text that is not saved, from the linked folder.
    #[serde(default)]
    drafts: Vec<String>,
}

struct Refusal {
    path: Option<String>,
    code: &'static str,
    note: String,
}

fn refusal(code: &'static str, note: impl Into<String>) -> Refusal {
    Refusal {
        path: None,
        code,
        note: note.into(),
    }
}

impl From<String> for Refusal {
    fn from(note: String) -> Self {
        let code = if note == STOPPED { "stopped" } else { "failed" };
        refusal(code, note)
    }
}

fn hexadecimal(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

fn line(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim_end_matches('\n').into()
}

/// The one line of a small file of Git's.
fn pointer(path: &Path) -> Option<String> {
    let mut text = String::new();
    let file = File::open(path).ok()?;
    file.take(2 * libc::PATH_MAX as u64)
        .read_to_string(&mut text)
        .ok()?;
    Some(text.trim_end_matches(['\n', '\r']).to_owned())
}

/// Each file under a folder of hooks, by its place there, with its permissions and a name for what it holds. What cannot
/// be read is named by its dates, so that it stops nothing and a change of it still shows. A link to a folder is named by
/// where it leads: it is not followed, so nothing is read elsewhere, and nothing twice.
fn programs_in(folder: &Path, inside: &Path, deep: bool, found: &mut Vec<(Vec<u8>, u32, String)>) {
    let dated = |info: &fs::Metadata, why: ErrorKind| format!("{why:?} {} {} {}", info.size(), info.ctime(), info.ctime_nsec());
    let mut add = |path: &Path, mode, content| found.push((path.as_os_str().as_encoded_bytes().to_vec(), mode, content));
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => return,
        Err(e) => {
            let info = folder.symlink_metadata();
            return add(inside, info.as_ref().map_or(0, |i| i.mode()), info.map_or(String::new(), |i| dated(&i, e.kind())));
        }
    };
    let mut folders = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            add(inside, 0, "unreadable".into());
            continue;
        };
        let (path, name) = (entry.path(), inside.join(entry.file_name()));
        if inside.as_os_str().is_empty() && name.as_os_str().as_encoded_bytes().ends_with(b".sample") {
            continue; // Git never runs these
        }
        match path.metadata() {
            Ok(info) if info.is_file() => {
                let mut hash = Sha256::new();
                let read = File::open(&path).and_then(|mut file| std::io::copy(&mut file, &mut hash));
                let content = read.map_or_else(|e| dated(&info, e.kind()), |_| format!("{:x}", hash.finalize()));
                add(&name, info.mode(), content);
            }
            Ok(info) if info.is_dir() => match fs::read_link(&path) {
                Ok(to) => add(&name, info.mode(), STANDARD.encode(to.as_os_str().as_encoded_bytes())),
                Err(_) => {
                    add(&name, info.mode(), String::new());
                    folders.push((path, name));
                }
            },
            Ok(info) => add(&name, info.mode(), String::new()),
            Err(_) => add(&name, 0, String::new()), // a link to nothing
        }
    }
    if deep {
        for (path, name) in folders {
            programs_in(&path, &name, deep, found);
        }
    }
}

/// A repository and the folder it is about, found as Git finds it, but from this folder only.
struct Place {
    /// Holds the files. The linked folder, or a folder around it.
    top: Folder,
    /// From `top` to the linked folder: empty, or ends with '/'.
    prefix: String,
    /// Its own state (index, HEAD, a merge under way).
    git: PathBuf,
    /// What several checkouts share: objects, branches, settings, hooks.
    common: PathBuf,
    /// A `.git` file led here, and only the settings can say that it is really about this folder.
    unproven: bool,
}

fn find(folder: &Folder) -> Result<Option<Place>, String> {
    folder.open()?;
    for dir in folder.path.ancestors() {
        // As Git does, never go on to another disk.
        if dir.metadata().map_or(true, |i| i.dev() != folder.identity.0) {
            break;
        }
        let git = dir.join(".git");
        let info = match git.symlink_metadata() {
            Ok(info) => info,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("This repository could not be read: {e}")),
        };
        let top = Folder::resolve(dir)?;
        let rest = folder.path.strip_prefix(dir).expect("an ancestor");
        let rest = rest.to_str().ok_or("This folder has a name Git cannot use here.")?;
        let prefix = if rest.is_empty() {
            String::new()
        } else {
            format!("{rest}/")
        };
        let place = |git: PathBuf, common, unproven| {
            if !git.join("HEAD").exists() {
                return Err("The .git folder here is not a complete repository.".to_owned());
            }
            Ok(Some(Place {
                top,
                prefix,
                git,
                common,
                unproven,
            }))
        };
        if info.is_dir() {
            if git.join("commondir").symlink_metadata().is_ok() {
                return Err("This repository takes its data from another one. Use Git in a terminal here.".into());
            }
            return place(git.clone(), git, false);
        }
        // A worktree or a submodule keeps its data elsewhere. Both sides must name each other: a file written in the
        // folder cannot open another repository by itself.
        let named = info.is_file().then(|| pointer(&git)).flatten();
        let named = named.as_deref().and_then(|text| text.strip_prefix("gitdir: ")).ok_or(UNNAMED)?;
        let data = dir.join(named).canonicalize().map_err(|_| UNNAMED)?;
        let Some(common) = pointer(&data.join("commondir")) else {
            return place(data.clone(), data, true);
        };
        let common = data.join(common).canonicalize().map_err(|_| UNNAMED)?;
        let back = pointer(&data.join("gitdir")).and_then(|path| data.join(path).canonicalize().ok());
        if back.as_ref() != Some(&git) || data.parent() != Some(&common.join("worktrees")) {
            return Err(UNNAMED.into());
        }
        return place(data, common, false);
    }
    Ok(None)
}

impl Place {
    fn operation(&self) -> Option<&'static str> {
        [
            ("rebase-merge", "rebase"),
            ("rebase-apply", "rebase"),
            ("MERGE_HEAD", "merge"),
            ("CHERRY_PICK_HEAD", "cherry-pick"),
            ("REVERT_HEAD", "revert"),
        ]
        .into_iter()
        .find(|(name, _)| self.git.join(name).exists())
        .map(|(_, operation)| operation)
    }

    /// When another program took the index, in milliseconds.
    fn locked(&self) -> Option<u64> {
        let info = self.git.join("index.lock").symlink_metadata().ok()?;
        let since = info.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
        Some(since.as_millis() as u64)
    }

    /// What Git reads outside the linked folder.
    fn elsewhere(&self, folder: &Folder) -> Vec<&Path> {
        let mut places = Vec::new();
        for path in [&self.top.path, &self.git, &self.common] {
            if !path.starts_with(&folder.path) && !places.contains(&path.as_path()) {
                places.push(path.as_path());
            }
        }
        places
    }
}

/// The scope, the name and the value of each, then its bytes as they are.
type Settings = Vec<(String, String, String, Vec<u8>)>;
/// A path in conflict: the entry of the user's side, if it has one, and how long the names of objects are here.
type Conflicts = HashMap<Vec<u8>, (Option<(String, String)>, usize)>;
type Index = BTreeMap<Vec<u8>, (String, String)>;

struct Output {
    code: i32,
    stdout: Vec<u8>,
    stderr: Tail,
}

impl Output {
    fn ok(self) -> Result<Vec<u8>, String> {
        if self.code == 0 {
            return Ok(self.stdout);
        }
        let mut why = self.stderr.text().trim().to_owned();
        if self.stderr.cut {
            why.insert_str(0, "[The beginning of this output is left out.] ");
        }
        Err(if why.is_empty() {
            format!("Git stopped with code {}.", self.code)
        } else {
            why
        })
    }
}

/// Two readings that do not depend on each other.
fn both<A: Send, B>(first: impl FnOnce() -> A + Send, second: impl FnOnce() -> B) -> (A, B) {
    std::thread::scope(|scope| {
        let first = scope.spawn(first);
        let second = second();
        (first.join().expect("a reading of Git does not panic"), second)
    })
}

/// The Git of the user's terminal. On macOS /usr/bin/git only asks to install the real one when there is none.
fn program(path_env: &str) -> Result<PathBuf, String> {
    let runs = |path: &Path| {
        path.is_absolute()
            && path.is_file()
            && std::ffi::CString::new(path.as_os_str().as_encoded_bytes())
                .is_ok_and(|p| unsafe { libc::access(p.as_ptr(), libc::X_OK) } == 0)
    };
    let mut found = path_env.split(':').map(|dir| Path::new(dir).join("git"));
    if cfg!(target_os = "macos") {
        let real = [
            "/Library/Developer/CommandLineTools/usr/bin/git",
            "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
        ];
        let real = real.into_iter().map(PathBuf::from).find(|p| runs(p));
        return found
            .find(|p| p != Path::new("/usr/bin/git") && runs(p))
            .or(real)
            .ok_or("Square needs Git here. Run xcode-select --install in Terminal.".into());
    }
    found
        .find(|p| runs(p))
        .ok_or("Square needs Git here. Install the git package.".into())
}

/// One operation in one repository.
struct Work<'a> {
    job: &'a Job,
    place: Place,
    folder: Folder,
    /// The root of the repository, held open: Git starts there whatever its path becomes.
    root: File,
    git: PathBuf,
    path_env: String,
    profile: PathBuf,
    /// How much of what a program prints beside its answer is kept.
    limit: usize,
}

impl<'a> Work<'a> {
    fn new(job: &'a Job, place: Place, folder: Folder, path_env: String, profile: PathBuf, limit: usize) -> Result<Self, String> {
        Ok(Self {
            root: place.top.open()?,
            git: program(&path_env)?,
            job,
            place,
            folder,
            path_env,
            profile,
            limit,
        })
    }

    fn command(&self, options: &[&str], args: &[&str]) -> Command {
        let mut command = Command::new(&self.git);
        host_process::user_environment(&mut command, &self.path_env);
        if let Some(above) = self.place.top.path.parent() {
            command.env("GIT_CEILING_DIRECTORIES", above);
        }
        // A setting of the repository can name a program here, which `git status` would run. Nothing needs it.
        command.args(["-c", "core.fsmonitor=false"]);
        for option in options {
            command.args(["-c", option]);
        }
        command.args(args);
        let root = self.root.as_raw_fd();
        // Only an async-signal-safe call between fork and exec.
        unsafe {
            command.pre_exec(move || match libc::fchdir(root) {
                0 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            })
        };
        command
    }

    fn run(&self, command: Command, input: Option<&[u8]>, limit: Option<usize>) -> Result<Output, String> {
        let input = match input {
            None => Stdio::null(),
            // Unlinked already: neither a list of names nor a message stays on the disk.
            Some(bytes) => (|| {
                let mut file = tempfile::tempfile()?;
                file.write_all(bytes)?;
                file.rewind()?;
                Ok(Stdio::from(file))
            })()
            .map_err(|e: std::io::Error| format!("Cannot prepare Git: {e}"))?,
        };
        let kept = Mutex::new((Vec::new(), Tail::new(self.limit)));
        let full = AtomicBool::new(false);
        let code = host_process::run_input(command, input, &self.job.cancel, |name, data| {
            let mut kept = kept.lock().unwrap();
            if name != "stdout" {
                kept.1.add(data);
            } else if limit.is_some_and(|limit| kept.0.len() + data.len() > limit) {
                full.store(true, Ordering::Release);
                self.job.cancel.store(true, Ordering::Release);
            } else {
                kept.0.extend(data);
            }
        });
        let (stdout, stderr) = kept.into_inner().unwrap();
        if full.into_inner() {
            return Err(FULL.into());
        }
        match code {
            Ok(code) => Ok(Output { code, stdout, stderr }),
            Err(_) if self.job.cancel.load(Ordering::Acquire) => Err(STOPPED.into()),
            Err(error) => Err(format!("Git could not run: {error}")),
        }
    }

    /// A reading: Git writes nothing for it, not even the dates it keeps in the index, and fetches nothing.
    fn read(&self, args: &[&str]) -> Result<Output, String> {
        self.read_with(args, None, None, None)
    }

    fn read_with(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        index: Option<&Path>,
        limit: Option<usize>,
    ) -> Result<Output, String> {
        let mut command = self.command(&[], args);
        command
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_LITERAL_PATHSPECS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALLOW_PROTOCOL", "")
            .env("GIT_LFS_SKIP_SMUDGE", "1");
        if let Some(index) = index {
            command.env("GIT_INDEX_FILE", index);
        }
        self.run(command, input, limit)
    }

    /// The settings in force, with the scope of each. Reading them runs nothing.
    fn settings(&self) -> Result<Settings, String> {
        let raw = self.read(&["config", "--list", "-z", "--show-scope"])?.ok()?;
        let mut fields = raw.split(|b| *b == 0);
        let mut found = Vec::new();
        while let (Some(scope), Some(raw)) = (fields.next(), fields.next()) {
            let entry = String::from_utf8_lossy(raw);
            let (key, value) = entry.split_once('\n').unwrap_or((&entry, "true"));
            found.push((String::from_utf8_lossy(scope).into_owned(), key.to_owned(), value.to_owned(), raw.to_owned()));
        }
        Ok(found)
    }

    /// Names what this repository can make Git run: its own settings, and all that its folder of hooks holds. What only
    /// follows a branch or names a remote runs nothing, and changes all the time. In doubt a setting counts. No program of
    /// the repository runs for it.
    fn programs(&self) -> Result<String, String> {
        let (settings, about) = both(
            || self.settings(),
            || self.read(&["rev-parse", "--show-toplevel", "--absolute-git-dir"]),
        );
        let settings = settings?;
        let last = |name: &str| settings.iter().rev().find(|(_, key, ..)| key == name).map(|(_, _, value, _)| value);
        if self.place.unproven && last("core.worktree").is_none() {
            return Err(UNNAMED.into());
        }
        // Whatever these settings say, Git must be about this folder and the data found for it.
        let about = line(&about?.ok()?);
        let same = |found: Option<&str>, path: &Path| {
            found.and_then(|found| Path::new(found).canonicalize().ok()).as_deref() == Some(path)
        };
        let mut about = about.lines();
        if !same(about.next(), &self.place.top.path) || !same(about.next(), &self.place.git) {
            return Err("This repository is set to work on another folder. Use Git in a terminal here.".into());
        }
        let inert = |key: &str| {
            key.starts_with("branch.") && !key.ends_with(".mergeoptions")
                || key.starts_with("remote.") && [".url", ".pushurl", ".fetch"].iter().any(|end| key.ends_with(end))
        };
        let own: Vec<_> = settings
            .iter()
            .filter(|(scope, key, ..)| matches!(scope.as_str(), "local" | "worktree") && !inert(key))
            .map(|(scope, .., raw)| (scope, STANDARD.encode(raw)))
            .collect();
        let hooks = self.hooks(last("core.hookspath").is_some())?;
        let mut found = Vec::new();
        // The settings can give the whole project as the folder of the hooks, or Git's own. Only what Git looks for there
        // counts then: any edit would ask again otherwise.
        let real = hooks.canonicalize().unwrap_or_else(|_| hooks.clone());
        let deep = ![&self.place.top.path, &self.place.git, &self.place.common].iter().any(|path| path.starts_with(&real));
        programs_in(&hooks, Path::new(""), deep, &mut found);
        found.sort();
        let identity = |path: &Path| Folder::resolve(path)?.key();
        let all = json!([
            own,
            hooks.as_os_str().as_encoded_bytes(),
            found,
            self.place.top.key()?,
            identity(&self.place.git)?,
            identity(&self.place.common)?
        ]);
        Ok(format!("{:x}", Sha256::digest(all.to_string())))
    }

    /// Where Git looks for the hooks.
    fn hooks(&self, set: bool) -> Result<PathBuf, String> {
        if !set {
            return Ok(self.place.common.join("hooks"));
        }
        let path = self.read(&["config", "-z", "--type=path", "--get", "core.hooksPath"])?.ok()?;
        let path = path.strip_suffix(b"\0").unwrap_or(&path);
        Ok(self.place.top.path.join(OsStr::from_bytes(path)))
    }

    fn trusted(&self) -> Result<Option<bool>, String> {
        if !grant(&self.profile, &self.folder)?.exists() {
            return Ok(None); // Git does not even start
        }
        Ok(granted(&self.profile, &self.folder, &self.programs()?))
    }

    fn turn_on(&self, shown: Option<&str>) -> Result<(), Refusal> {
        let programs = self.programs()?;
        if Some(programs.as_str()) != shown {
            return Err(refusal("changed", OTHERS));
        }
        let record = Grant {
            folder: self.folder.clone(),
            programs,
        };
        let bytes = serde_json::to_vec(&record).map_err(|e| e.to_string())?;
        settings::write_private(&grant(&self.profile, &self.folder)?, &bytes)
            .map_err(|e| format!("Cannot remember this choice: {e}").into())
    }

    fn head(&self) -> Result<Option<String>, String> {
        let found = self.read(&["rev-parse", "--verify", "-q", "HEAD^{commit}"])?;
        Ok((found.code == 0).then(|| line(&found.stdout)))
    }

    /// The whole index as Git lists it, by name for what is not in conflict, and the names in conflict.
    fn index(&self, file: Option<&Path>) -> Result<(Vec<u8>, Index, Conflicts), String> {
        let raw = self.read_with(&["ls-files", "--stage", "-z"], None, file, None)?.ok()?;
        let (mut entries, mut conflicts) = (Index::new(), Conflicts::new());
        for record in raw.split(|b| *b == 0).filter(|r| !r.is_empty()) {
            let cut = record.iter().position(|b| *b == b'\t').ok_or("Git gave an unknown index.")?;
            let head = String::from_utf8_lossy(&record[..cut]);
            let mut fields = head.split(' ');
            let (Some(mode), Some(oid), Some(stage)) = (fields.next(), fields.next(), fields.next()) else {
                return Err("Git gave an unknown index.".into());
            };
            let path = record[cut + 1..].to_vec();
            if stage == "0" {
                entries.insert(path, (mode.into(), oid.into()));
            } else {
                let kept = conflicts.entry(path).or_insert((None, oid.len()));
                if stage == "2" {
                    kept.0 = Some((mode.into(), oid.into()));
                }
            }
        }
        Ok((raw, entries, conflicts))
    }

    /// Names all that a commit made now would hold: the index, the commit and the branch it follows, a merge under way.
    fn digest(&self, index: &[u8]) -> Result<String, String> {
        let (branch, head) = both(|| self.read(&["symbolic-ref", "-q", "HEAD"]), || self.head());
        let branch = branch?.stdout;
        let merging = fs::read(self.place.git.join("MERGE_HEAD")).unwrap_or_default();
        let all = json!([format!("{:x}", Sha256::digest(index)), head?, line(&branch), line(&merging),
            self.place.operation()]);
        Ok(format!("{:x}", Sha256::digest(all.to_string())))
    }

    fn message(&self) -> Result<Option<String>, String> {
        for name in ["MERGE_MSG", "SQUASH_MSG"] {
            if let Ok(text) = fs::read(self.place.git.join(name)) {
                let kept = self.read_with(&["stripspace", "--strip-comments"], Some(&text), None, None)?.ok()?;
                return Ok(Some(line(&kept)));
            }
        }
        Ok(None)
    }

    fn status(&self) -> Result<Value, String> {
        // First: what is staged meanwhile then makes a commit refuse, and is never committed unseen.
        let index = self.digest(&self.index(None)?.0)?;
        let mut args = vec!["status", "--porcelain=v2", "--branch", "--ahead-behind", "-z", "--untracked-files=all"];
        // `dirty`: never start Git in a submodule, whose own settings can name programs too.
        args.extend(["--ignore-submodules=dirty", "--renames", "--", "."]);
        if !self.place.prefix.is_empty() {
            *args.last_mut().unwrap() = &self.place.prefix;
        }
        let staged = |form: &str| {
            let options = ["--cached", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-abbrev"];
            self.read(&[&["diff", form], &options[..]].concat())?.ok()
        };
        let (status, sizes) = both(|| self.read(&args)?.ok(), || staged("--numstat"));
        let outside = if self.place.prefix.is_empty() {
            Vec::new()
        } else {
            staged("--raw")?
        };
        Ok(json!({"state":"ready", "status":STANDARD.encode(status?), "sizes":STANDARD.encode(sizes?),
            "outside":STANDARD.encode(outside), "index":index, "message":self.message()?}))
    }

    fn blob(&self, oid: &str, path: Option<&str>, limit: usize, exact: bool) -> Result<Value, String> {
        if !hexadecimal(oid) {
            return Err("Invalid Git object.".into());
        }
        let size = line(&self.read(&["cat-file", "-s", oid])?.ok()?);
        if size.parse::<usize>().map_or(true, |size| size > limit) {
            return Ok(json!({"large":true}));
        }
        let filtered = path.map(|path| format!("--path={path}"));
        let args = match &filtered {
            Some(path) => vec!["cat-file", "--filters", path, oid],
            None => vec!["cat-file", "blob", oid],
        };
        let found = match exact {
            true => self.run(self.command(&[], &args), None, Some(limit)),
            false => self.read_with(&args, None, None, Some(limit)),
        };
        match found {
            Err(why) if why == FULL => Ok(json!({"large":true})),
            found => Ok(json!({"data":STANDARD.encode(found?.ok()?)})),
        }
    }

    /// The file or link at this path now, reached without following any link. A folder there means that the file is gone.
    fn version(&self, path: &str) -> Option<Version> {
        let (folder, leaf) = trash::parent(&self.root, path).ok()?;
        let mut info = std::mem::MaybeUninit::<libc::stat>::uninit();
        let flags = libc::AT_SYMLINK_NOFOLLOW;
        if unsafe { libc::fstatat(folder.as_raw_fd(), leaf.as_ptr(), info.as_mut_ptr(), flags) } != 0 {
            return None;
        }
        let info = unsafe { info.assume_init() };
        if info.st_mode & libc::S_IFMT == libc::S_IFDIR {
            return None;
        }
        #[allow(clippy::unnecessary_cast)]
        let date = |seconds: i64, rest: i64| seconds.saturating_mul(1_000_000_000).saturating_add(rest);
        #[allow(clippy::unnecessary_cast)]
        Some(Version {
            identity: (info.st_dev as u64, info.st_ino as u64),
            mode: info.st_mode as u32,
            size: info.st_size as u64,
            modified: date(info.st_mtime as i64, info.st_mtime_nsec as i64),
            changed: date(info.st_ctime as i64, info.st_ctime_nsec as i64),
        })
    }

    /// Write entries in the index, all or none. No program of the repository takes part, but its hook on the index.
    fn write(&self, lines: &[u8]) -> Result<(), Refusal> {
        if lines.is_empty() {
            return Ok(());
        }
        let args = ["update-index", "--replace", "-z", "--index-info"];
        let done = self.run(self.command(&[], &args), Some(lines), None)?;
        if done.code != 0 {
            return Err(if self.place.locked().is_some() {
                refusal("locked", LOCKED)
            } else {
                refusal("failed", done.ok().unwrap_err())
            });
        }
        Ok(())
    }

    /// The path in the repository of what a click names from the linked folder. Only a row staged outside it starts with `..`.
    fn at(&self, item: &str) -> Option<String> {
        let mut inside: Vec<_> = self.place.prefix.split_terminator('/').collect();
        let mut rest = item;
        while let Some(above) = rest.strip_prefix("../") {
            inside.pop()?;
            rest = above;
        }
        inside.push(rest);
        Some(inside.join("/"))
    }

    /// The runtime cannot lead a click on one file to another. A renamed file has a second path, its old name, and nothing
    /// is there to take or to lose: `old` says so.
    fn strangers<'e>(&self, entries: &'e [Entry], old: impl Fn(&Entry) -> bool) -> (Vec<Refusal>, HashSet<&'e str>) {
        let (mut refused, mut failed) = (Vec::new(), HashSet::new());
        let named: HashSet<_> = entries.iter().filter(|e| self.at(&e.item).as_ref() == Some(&e.path)).map(|e| &e.item).collect();
        for entry in entries {
            let own = self.at(&entry.item).as_ref() == Some(&entry.path);
            if !(own || named.contains(&entry.item) && old(entry)) && failed.insert(entry.item.as_str()) {
                refused.push(Refusal { path: Some(entry.item.clone()), ..refusal("denied", OUTSIDE) });
            }
        }
        (refused, failed)
    }

    /// Stage or unstage one change of a file: the index takes `content`, the text with that change alone. The runtime made
    /// it, and what it leaves alone must be, byte for byte, what the index holds.
    fn part(&self, entry: &Entry, change: &Change, staging: bool, said: &mut Tail) -> Result<(), Refusal> {
        if self.place.locked().is_some() {
            return Err(refusal("locked", LOCKED));
        }
        if self.at(&entry.item).as_ref() != Some(&entry.path) || entry.item.starts_with("../") {
            return Err(refusal("denied", OUTSIDE));
        }
        let (_, now, conflicts) = self.index(None)?;
        let name = entry.path.as_bytes();
        if conflicts.contains_key(name) {
            return Err(refusal("conflict", "Resolve this conflict first."));
        }
        let moved = || staging && self.version(&entry.path) != entry.file;
        let (Some((mode, old)), Some(content)) = (&entry.index, &entry.content) else {
            return Err(refusal("denied", WHOLE));
        };
        if now.get(name) != entry.index.as_ref() || moved() {
            return Err(refusal("changed", CHANGED));
        }
        let content = STANDARD.decode(content).map_err(|_| "Invalid Git request.".to_owned())?;
        let before = self.read(&["cat-file", "blob", old])?.ok()?;
        let path = format!("--path={}", entry.path);
        let form = if staging { path.as_str() } else { "--no-filters" };
        let made = self.run(self.command(&[], &["hash-object", "-w", "--stdin", form]), Some(&content), None)?;
        said.join(&made.stderr);
        if made.code != 0 {
            return Err(refusal("filter", made.ok().unwrap_err()));
        }
        let new = line(&made.stdout);
        if !hexadecimal(&new) {
            return Err(refusal("failed", "Git gave an unknown object."));
        }
        let after = self.read(&["cat-file", "blob", &new])?.ok()?;
        let taken = if staging { change.before } else { change.after };
        if !same_around(&before, &after, taken) {
            return Err(refusal("filter", WHOLE));
        }
        if &new == old {
            return Err(refusal("failed", "Git sees no difference in this change. Nothing was done."));
        }
        if moved() {
            return Err(refusal("changed", CHANGED));
        }
        self.write(format!("{mode} {new}\t{}\0", entry.path).as_bytes())
    }

    /// Stage the files as they were shown. Git reads each one into a copy of the index, with the user's filters. Only
    /// what did not change from the moment it was shown to the end of that reading goes to the index.
    /// `shown`: then all of them or none, from the very index that was shown.
    fn stage(&self, entries: &[Entry], shown: Option<&str>, said: &mut Tail) -> Result<(Vec<String>, Vec<Refusal>), Refusal> {
        if self.place.locked().is_some() {
            return Err(refusal("locked", LOCKED));
        }
        let private = tempfile::Builder::new()
            .prefix("square-git-")
            .tempdir()
            .map_err(|e| format!("Cannot prepare Git: {e}"))?;
        let copy = private.path().join("index");
        match fs::copy(self.place.git.join("index"), &copy) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(format!("The index could not be read: {e}").into()),
            _ => (),
        }
        let (raw, before, conflicts) = self.index(Some(&copy))?;
        if let Some(shown) = shown {
            if self.digest(&raw)? != shown {
                return Err(refusal("changed", STAGED));
            }
        }
        let (mut refused, mut failed) = self.strangers(entries, |entry| entry.file.is_none() && entry.index.is_some());
        for entry in entries {
            let name = entry.path.as_bytes();
            let conflict = conflicts.get(name);
            let now = conflict.map_or(before.get(name), |(ours, _)| ours.as_ref());
            let (code, note) = if conflict.is_some() && shown.is_some() {
                ("conflict", "Resolve this conflict first.")
            } else if now != entry.index.as_ref() || self.version(&entry.path) != entry.file {
                ("changed", CHANGED)
            } else {
                continue;
            };
            if failed.insert(&entry.item) {
                refused.push(Refusal { path: Some(entry.item.clone()), ..refusal(code, note) });
            }
        }
        // The hook on the index is for the real one.
        let add = |names: &[u8]| -> Result<(Output, bool), String> {
            let trace = private.path().join("trace");
            let _ = fs::remove_file(&trace);
            let args = ["update-index", "--add", "--remove", "--replace", "-z", "--stdin"];
            let mut command = self.command(&["core.hooksPath=/dev/null", "core.splitIndex=false"], &args);
            command.env("GIT_INDEX_FILE", &copy).env("GIT_TRACE2_EVENT", &trace);
            Ok((self.run(command, Some(names), None)?, last_failure(&trace).is_some()))
        };
        let named = |entries: &mut dyn Iterator<Item = &Entry>| {
            entries.flat_map(|e| [e.path.as_bytes(), b"\0"].concat()).collect::<Vec<u8>>()
        };
        let all = add(&named(&mut entries.iter().filter(|e| !failed.contains(e.item.as_str()))))?.0;
        if all.code == 0 {
            said.join(&all.stderr);
        } else {
            // One file must not hold back the others: Git gives up at the first it cannot take.
            for item in entries.iter().map(|e| e.item.as_str()).collect::<Vec<_>>() {
                if failed.contains(item) {
                    continue;
                }
                let (done, filter) = add(&named(&mut entries.iter().filter(|e| e.item == item)))?;
                if done.code == 0 {
                    said.join(&done.stderr);
                    continue;
                }
                failed.insert(item);
                let code = if filter { "filter" } else { "failed" };
                refused.push(Refusal { path: Some(item.into()), ..refusal(code, done.ok().unwrap_err()) });
            }
        }
        let (raw, after, _) = self.index(Some(&copy))?;
        for entry in entries {
            let lost = entry.file.is_some() != after.contains_key(entry.path.as_bytes());
            if (lost || self.version(&entry.path) != entry.file) && failed.insert(&entry.item) {
                refused.push(Refusal { path: Some(entry.item.clone()), ..refusal("changed", CHANGED) });
            }
        }
        if shown.is_some() && !refused.is_empty() {
            return Ok((Vec::new(), refused));
        }
        let kept = entries.iter().filter(|e| !failed.contains(e.item.as_str()));
        let mut text = lines(kept.clone().map(|e| (e, after.get(e.path.as_bytes()))));
        // A conflict resolved by leaving the file out, when the user's side had none.
        for entry in kept.clone().filter(|e| e.index.is_none() && e.file.is_none()) {
            if let Some((_, width)) = conflicts.get(entry.path.as_bytes()) {
                text.extend(format!("0 {}\t{}\0", "0".repeat(*width), entry.path).bytes());
            }
        }
        self.write(&text)?;
        // So that Git does not read these files again each time. The index is written: nothing here undoes it.
        let refresh = self.command(&[], &["update-index", "-q", "--refresh"]);
        let _ = self.run(refresh, None, None);
        if shown.is_some() && self.digest(&raw)? != self.digest(&self.index(None)?.0)? {
            return Err(refusal("changed", STAGED));
        }
        Ok((done(kept), refused))
    }

    /// Put the entries of the last commit back in the index. The files are not touched.
    fn unstage(&self, entries: &[Entry]) -> Result<(Vec<String>, Vec<Refusal>), Refusal> {
        if self.place.locked().is_some() {
            return Err(refusal("locked", LOCKED));
        }
        let (_, now, conflicts) = self.index(None)?;
        let (mut refused, mut failed) = self.strangers(entries, |entry| entry.index.is_none() && entry.head.is_some());
        for entry in entries {
            let name = entry.path.as_bytes();
            if (conflicts.contains_key(name) || now.get(name) != entry.index.as_ref()) && failed.insert(&entry.item) {
                refused.push(Refusal { path: Some(entry.item.clone()), ..refusal("changed", CHANGED) });
            }
        }
        let kept = entries.iter().filter(|e| !failed.contains(e.item.as_str()));
        self.write(&lines(kept.clone().map(|e| (e, e.head.as_ref()))))?;
        Ok((done(kept), refused))
    }

    /// Give files back as they are in the index. What is on the disk goes to the trash first, never away, and nothing is
    /// ever written over: Git refuses to when the place is taken. A new file only goes to the trash.
    fn discard(&self, entries: &[Entry], answer: &mut Answer) -> Result<(), Refusal> {
        if self.place.locked().is_some() {
            return Err(refusal("locked", LOCKED));
        }
        let (_, index, conflicts) = self.index(None)?;
        // Git would call a text changed by its size alone, though only its line breaks differ, as its settings want.
        let texts = entries.iter().filter(|e| e.text && index.get(e.path.as_bytes()) == e.index.as_ref());
        self.write(&lines(texts.map(|e| (e, e.index.as_ref()))))?;
        for entry in entries {
            if self.job.cancel.load(Ordering::Acquire) {
                return Err(refusal("stopped", STOPPED));
            }
            let name = entry.path.as_bytes();
            let known = conflicts.contains_key(name) || index.get(name) != entry.index.as_ref();
            let one = if self.at(&entry.item).as_ref() != Some(&entry.path) || entry.item.starts_with("../") {
                Err(refusal("denied", OUTSIDE))
            } else if known || self.version(&entry.path) != entry.file || entry.index.is_none() && entry.file.is_none() {
                Err(refusal("changed", CHANGED))
            } else if entry.text {
                continue;
            } else {
                self.discard_one(entry, answer)
            };
            match one {
                Ok(()) => answer.done.push(entry.item.clone()),
                Err(why) => answer.refused.push(Refusal { path: Some(entry.item.clone()), ..why }),
            }
        }
        Ok(())
    }

    fn discard_one(&self, entry: &Entry, answer: &mut Answer) -> Result<(), Refusal> {
        let restore = |options: &[&str]| -> Result<(), String> {
            let args = [&["checkout-index"][..], options, &["--", entry.path.as_str()][..]].concat();
            self.run(self.command(&[], &args), None, None)?.ok().map(drop)
        };
        if entry.index.is_some() {
            // Written elsewhere first: a filter that fails, or a full disk, leaves the file where it is.
            let trial = tempfile::Builder::new()
                .prefix("square-git-")
                .tempdir()
                .map_err(|e| format!("Cannot prepare Git: {e}"))?;
            restore(&[&format!("--prefix={}/", trial.path().display())])?;
            if trial.path().join(&entry.path).symlink_metadata().is_err() {
                return Err(refusal("failed", "Git could not give this file back. Nothing was done to it."));
            }
        }
        // The lock of the saves in this folder, which `carry` takes, lasts until the file is back.
        let folder = self.folder.open()?;
        if let Some(Version { identity, modified, size, .. }) = &entry.file {
            let facts = trash::Facts::file(*identity, *modified, *size);
            if self.version(&entry.path) != entry.file {
                return Err(refusal("changed", CHANGED));
            }
            trash::carry(&self.folder.path, &folder, &entry.item, &facts, trash::system)?;
            answer.trashed.push(entry.item.clone());
        }
        if entry.index.is_some() {
            restore(&["-u"]).map_err(|e| match entry.file {
                Some(_) => format!("Your version is in the Trash, but Git could not give the other one back: {e}"),
                None => e,
            })?;
        }
        Ok(())
    }

    /// The commits made on this branch since `before`, the oldest first.
    fn since(&self, before: Option<&str>) -> Result<Vec<String>, String> {
        let Some(head) = self.head()? else {
            return Ok(Vec::new());
        };
        let mut args = vec!["rev-list", "--reverse", "--first-parent", &head];
        let not = before.map(|oid| format!("^{oid}"));
        args.extend(not.as_deref());
        let found = self.read(&args)?.ok()?;
        Ok(line(&found).lines().map(str::to_owned).collect())
    }

    /// The tree and the message of a commit, as they are in the repository.
    fn commit_at(&self, oid: &str) -> Result<(String, Vec<u8>), String> {
        let raw = self.read(&["cat-file", "commit", oid])?.ok()?;
        let cut = raw.windows(2).position(|w| w == b"\n\n").ok_or("Git gave an unknown commit.")?;
        let tree = raw.split(|b| *b == b'\n').next().unwrap_or_default();
        let tree = String::from_utf8_lossy(tree.strip_prefix(b"tree ").unwrap_or_default()).into_owned();
        Ok((tree, raw[cut + 2..].to_vec()))
    }

    /// Run a Git that can last as long as a hook does. What it prints shows while it runs. Gives whether it succeeded,
    /// whether it was stopped, and the last program it started that failed.
    fn long(&self, mut command: Command, input: Stdio, answer: &mut Answer) -> Result<Ended, Refusal> {
        let private = tempfile::Builder::new()
            .prefix("square-git-")
            .tempdir()
            .map_err(|e| format!("Cannot prepare Git: {e}"))?;
        let trace = private.path().join("trace");
        command.env("GIT_TRACE2_EVENT", &trace);
        let result = host_process::run_input(command, input, &self.job.cancel, |_, data| {
            self.job.progress.lock().unwrap().output.add(data);
        });
        // From here the repository alone says what happened. A stop must not stop these readings.
        let stopped = self.job.cancel.swap(false, Ordering::AcqRel);
        answer.output.join(&self.job.progress.lock().unwrap().output);
        Ok(Ended { well: matches!(result, Ok(0)), stopped, failed: last_failure(&trace) })
    }

    /// `amend`: replace the last commit. Then whether the user was told that a server has it.
    fn commit(&self, index: &str, message: &str, all: Option<&[Entry]>, amend: Option<bool>, answer: &mut Answer) -> Result<(), Refusal> {
        if message.trim().is_empty() || message.contains('\0') {
            return Err(refusal("failed", "Write a message for this commit first."));
        }
        let operation = self.place.operation();
        if operation == Some("rebase") {
            return Err(refusal("failed", "A rebase is under way. Continue it in a terminal."));
        }
        if amend.is_some() && operation.is_some() {
            return Err(refusal("failed", UNDER_WAY));
        }
        if self.place.locked().is_some() {
            return Err(refusal("locked", LOCKED));
        }
        // Asked before staging anything for this commit.
        let settings = vec!["user.useConfigOnly=true"];
        for who in ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] {
            if self.run(self.command(&settings, &["var", who]), None, None)?.code != 0 {
                return Err(refusal("identity", "Git does not know your name and email address. Set user.name and user.email, then commit again."));
            }
        }
        if let Some(entries) = all {
            let (staged, refused) = self.stage(entries, Some(index), &mut answer.output)?;
            answer.done = staged;
            if !refused.is_empty() {
                answer.refused = refused;
                return Ok(());
            }
        }
        let (raw, _, conflicts) = self.index(None)?;
        if !conflicts.is_empty() {
            return Err(refusal("conflict", "Resolve the conflicts first."));
        }
        if all.is_none() && self.digest(&raw)? != index {
            return Err(refusal("changed", STAGED));
        }
        let tree = line(&self.run(self.command(&[], &["write-tree"]), None, None)?.ok()?);
        let before = self.head()?;
        if let Some(told) = amend {
            let head = before.as_deref().ok_or_else(|| refusal("failed", NO_COMMIT))?;
            self.told(head, told)?;
            let (held, text) = self.commit_at(head)?;
            if held == tree && text.trim_ascii_end() == message.as_bytes().trim_ascii_end() {
                return Err(refusal("failed", "The last commit already holds this, with this message."));
            }
        } else {
            let unchanged = match &before {
                Some(head) => self.commit_at(head)?.0 == tree,
                None => raw.is_empty(),
            };
            if unchanged && operation.is_none() {
                return Err(refusal("failed", "Nothing is staged."));
            }
        }
        // A filter ran since the first check, or another program.
        if self.trusted()? != Some(true) {
            return Err(refusal("denied", TURN_ON));
        }
        let mut args = vec!["commit", "-q", "--cleanup=verbatim", "-F", "-"];
        args.extend(amend.map(|_| "--amend"));
        let command = self.command(&settings, &args);
        let mut input = tempfile::tempfile().map_err(|e| format!("Cannot prepare Git: {e}"))?;
        input
            .write_all(message.as_bytes())
            .and_then(|_| input.rewind())
            .map_err(|e| format!("Cannot prepare Git: {e}"))?;
        let Ended { well: succeeded, stopped, failed: last } = self.long(command, input.into(), answer)?;
        let made = self.since(before.as_deref());
        let ours = made.as_ref().ok().and_then(|made| {
            made.iter().find_map(|oid| {
                let (tree, text) = self.commit_at(oid).ok()?;
                (succeeded || text == message.as_bytes()).then(|| (oid.clone(), tree, text))
            })
        });
        if let Some((oid, landed, text)) = ours {
            let files = landed != tree;
            let others = made.is_ok_and(|made| made.last() != Some(&oid));
            let note = match (files, text != message.as_bytes(), others) {
                (true, ..) => Some("This commit holds something else than what was shown: a hook or another program changed the files in it."),
                (_, _, true) => Some("Another commit was made on this branch at the same time."),
                (_, true, _) => Some("A hook or a setting changed the message."),
                _ => None,
            };
            answer.commit = json!({"oid":oid, "subject":subject(&text), "differs":files || text != message.as_bytes() || others, "note":note});
            return Ok(());
        }
        if succeeded {
            let note = "Git made this commit, but it could not be read back. Look at the history.";
            answer.commit = json!({"oid":"", "subject":subject(message.as_bytes()), "differs":true, "note":note});
            return Ok(());
        }
        let moved = match made {
            Ok(made) if made.is_empty() => "",
            _ => " The branch may have changed meanwhile: look at the history.",
        };
        let signs = || {
            let settings = self.settings().unwrap_or_default();
            let sign = settings.iter().rev().find(|(_, key, ..)| key == "commit.gpgsign");
            sign.is_some_and(|(_, _, v, _)| !matches!(v.to_lowercase().as_str(), "false" | "no" | "off" | "0" | ""))
        };
        let (code, note) = if stopped {
            ("stopped", format!("The commit was stopped. Nothing was committed.{moved}"))
        } else if let Some(Some(hook)) = &last {
            ("hook", format!("The {hook} hook refused this commit.{moved}"))
        } else if self.place.locked().is_some() {
            ("locked", format!("{LOCKED}{moved}"))
        } else if signs() {
            ("signature", format!("Git could not sign this commit. Nothing was committed.{moved}"))
        } else {
            ("failed", format!("Git did not make this commit.{moved}"))
        };
        Err(refusal(code, note))
    }

    /// The branch that HEAD follows, by its full name, even before its first commit.
    fn branch(&self) -> Result<Option<String>, String> {
        let found = self.read(&["symbolic-ref", "-q", "HEAD"])?;
        Ok((found.code == 0).then(|| line(&found.stdout)))
    }

    /// The branches of a server, as last seen here, that hold this commit.
    fn servers(&self, oid: &str) -> Result<Vec<String>, String> {
        let contains = format!("--contains={oid}");
        let found = self.read(&["for-each-ref", &contains, "--format=%(symref)%00%(refname)", "refs/remotes"])?.ok()?;
        let names = line(&found);
        Ok(names.lines().filter_map(|one| one.strip_prefix("\0refs/remotes/")).map(str::to_owned).collect())
    }

    fn told(&self, oid: &str, told: bool) -> Result<(), Refusal> {
        match self.servers(oid)?.first() {
            Some(name) if !told => Err(refusal("pushed", format!("This commit is already on {name}. Look again before you change it."))),
            _ => Ok(()),
        }
    }

    /// The branches of this repository, the last one worked on first, and the other folder where each is open.
    fn branches(&self) -> Result<Value, String> {
        let form = "--format=%(refname)%00%(objectname)%00%(worktreepath)%00";
        let found = self.read(&["for-each-ref", "--sort=refname", "--sort=-committerdate", form, "refs/heads"])?.ok()?;
        let fields: Vec<_> = found.split(|b| *b == 0).collect();
        let here = &self.place.top.path;
        let branches: Vec<_> = fields
            .chunks_exact(3)
            .filter_map(|one| {
                let name = std::str::from_utf8(one[0].strip_prefix(b"\n").unwrap_or(one[0])).ok()?;
                let elsewhere = Path::new(OsStr::from_bytes(one[2]));
                let other = !one[2].is_empty() && elsewhere.canonicalize().ok().as_ref() != Some(here);
                Some(json!({"name":name.strip_prefix("refs/heads/")?, "oid":line(one[1]),
                    "elsewhere":other.then(|| elsewhere.to_string_lossy())}))
            })
            .collect();
        Ok(json!({"branches":branches}))
    }

    /// The last commit, for the questions before it is replaced or undone.
    fn last_commit(&self) -> Result<Value, String> {
        let oid = self.head()?.ok_or(NO_COMMIT)?;
        // In UTF-8, whatever the encoding of the commit.
        let text = self.read(&["log", "-1", "--no-show-signature", "--encoding=UTF-8", "--format=%B", &oid, "--"])?.ok()?;
        let text = text.strip_suffix(b"\n").unwrap_or(&text);
        Ok(json!({"oid":oid, "subject":subject(text), "message":String::from_utf8_lossy(text),
            "parents":self.parents(&oid)?.len(), "pushed":self.servers(&oid)?}))
    }

    /// As the commit names them, whether or not this repository has them.
    fn parents(&self, oid: &str) -> Result<Vec<String>, String> {
        let raw = self.read(&["cat-file", "commit", oid])?.ok()?;
        let head = raw.split(|b| *b == b'\n').take_while(|l| !l.is_empty());
        Ok(head.filter_map(|l| l.strip_prefix(b"parent ")).map(line).collect())
    }

    fn still(&self) -> Result<(), Refusal> {
        if self.place.operation().is_some() {
            return Err(refusal("failed", UNDER_WAY));
        }
        if self.place.locked().is_some() {
            return Err(refusal("locked", LOCKED));
        }
        Ok(())
    }

    /// Go to another branch as `git switch` does, never by force: Git refuses when a change that is not committed would be
    /// lost, or an ignored file written over.
    fn switch(&self, branch: &str, drafts: &[String], answer: &mut Answer) -> Result<(), Refusal> {
        self.still()?;
        let full = format!("refs/heads/{branch}");
        let there = self.read(&["show-ref", "--verify", "--hash", "--", &full])?;
        let there = line(&there.stdout);
        if branch.starts_with('-') || !hexadecimal(&there) {
            return Err(refusal("changed", "This branch is no longer there. Nothing was changed."));
        }
        let (from, head) = (self.branch()?, self.head()?);
        if from.as_deref() == Some(&full) {
            answer.branch = json!({"name":branch, "created":false, "note":null});
            return Ok(());
        }
        let mut settings = Vec::new();
        if let Some(head) = &head {
            let contains = format!("--contains={head}");
            if from.is_none() && line(&self.read(&["for-each-ref", "--count=1", &contains])?.ok()?).is_empty() {
                return Err(refusal("alone", "The commit you are on belongs to no branch, and it would be hard to find again. Create a branch here first."));
            }
            let differ = |paths: &[&str]| -> Result<Vec<u8>, String> {
                self.read(&[&["diff-tree", "-r", "-z", "--name-only", "--no-renames", head, &there, "--"][..], paths].concat())?.ok()
            };
            for item in drafts {
                let path = self.at(item).ok_or_else(|| refusal("denied", OUTSIDE))?;
                if !differ(&[path.as_str()])?.is_empty() {
                    let note = "This file has text that is not saved, and it is not the same on the other branch. Save it, or undo it, first.";
                    return Err(Refusal { path: Some(item.clone()), ..refusal("draft", note) });
                }
            }
            // The other branch can bring hooks of its own. The user was not asked about those.
            let set = self.settings()?.iter().any(|(_, key, ..)| key == "core.hookspath");
            if let Some(inside) = self.hooks(set)?.strip_prefix(&self.place.top.path).ok().and_then(Path::to_str) {
                if !inside.is_empty() && !differ(&[inside])?.is_empty() {
                    settings.push("core.hooksPath=/dev/null");
                }
            }
        }
        let quiet = ["-q", "--no-progress", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules"];
        let args = [&["switch"][..], &quiet, &[branch]].concat();
        let ended = self.long(self.command(&settings, &args), Stdio::null(), answer)?;
        if self.branch()?.as_deref() == Some(&full) {
            let note = match (&ended.failed, ended.well) {
                (Some(Some(hook)), false) => Some(format!("The {hook} hook failed after that.")),
                (_, false) => Some("Git had something to say after that.".to_owned()),
                _ if !settings.is_empty() => Some("This branch has other hooks, which did not run.".to_owned()),
                _ => None,
            };
            answer.branch = json!({"name":branch, "created":false, "note":note});
            return Ok(());
        }
        if ended.stopped {
            return Err(refusal("stopped", "This was stopped, and the branch is the same. Some files may already be those of the other branch: look at the list."));
        }
        let branches = self.branches()?;
        let open = branches["branches"].as_array().into_iter().flatten().find(|one| one["name"] == branch);
        Err(match open.and_then(|one| one["elsewhere"].as_str()) {
            Some(folder) => refusal("elsewhere", format!("The branch {branch} is open in another folder, {folder}. Git opens a branch in one folder at a time.")),
            None if self.place.locked().is_some() => refusal("locked", LOCKED),
            None => refusal("kept", "Git did not change the branch. Your files are as they were."),
        })
    }

    /// A new branch at the commit that was shown. No file changes.
    fn create(&self, branch: &str, shown: Option<&str>, answer: &mut Answer) -> Result<(), Refusal> {
        self.still()?;
        let valid = !branch.contains('\0') && {
            let found = self.read(&["check-ref-format", "--branch", branch])?;
            found.code == 0 && line(&found.stdout) == branch
        };
        if !valid {
            return Err(refusal("name", "Git does not take this name for a branch."));
        }
        let settings = self.settings()?;
        let folded = settings.iter().rev().find(|(_, key, ..)| key == "core.ignorecase").is_some_and(|(_, _, v, _)| v == "true");
        let fold = |name: &str| if folded { name.to_lowercase() } else { name.to_owned() };
        let known = self.branches()?;
        let known = known["branches"].as_array().into_iter().flatten().filter_map(|one| one["name"].as_str());
        if let Some(name) = known.into_iter().find(|name| fold(name) == fold(branch)) {
            return Err(refusal("exists", format!("There is already a branch named {name}.")));
        }
        if self.head()?.as_deref() != shown {
            return Err(refusal("changed", "The last commit is no longer the one that was shown. Nothing was changed."));
        }
        let args = ["switch", "-q", "--no-progress", "--no-track", "--no-recurse-submodules", "-c", branch];
        let ended = self.long(self.command(&[], &args), Stdio::null(), answer)?;
        if self.branch()?.as_deref() == Some(&format!("refs/heads/{branch}")) {
            let note = (!ended.well).then_some("A hook failed after that.");
            answer.branch = json!({"name":branch, "created":true, "note":note});
            return Ok(());
        }
        Err(if ended.stopped {
            refusal("stopped", STOPPED)
        } else if self.place.locked().is_some() {
            refusal("locked", LOCKED)
        } else {
            refusal("kept", "Git did not create this branch.")
        })
    }

    /// Move the branch back to the commit before. Nothing else moves: the index still holds all of the commit, and Git's
    /// own journal (`git reflog`) and ORIG_HEAD still name it.
    fn uncommit(&self, index: &str, told: bool, answer: &mut Answer) -> Result<(), Refusal> {
        self.still()?;
        if self.digest(&self.index(None)?.0)? != index {
            return Err(refusal("changed", CHANGED));
        }
        let last = self.last_commit()?;
        let oid = last["oid"].as_str().unwrap_or_default().to_owned();
        self.told(&oid, told)?;
        let parent = self.parents(&oid)?.into_iter().next();
        let _ = self.run(self.command(&[], &["update-ref", "ORIG_HEAD", &oid]), None, None);
        let done = match &parent {
            Some(parent) => {
                if self.read(&["cat-file", "-e", parent])?.code != 0 {
                    return Err(refusal("failed", "This repository was copied without its older commits, so the one before is not here."));
                }
                // Only if HEAD is still that commit.
                self.run(self.command(&[], &["update-ref", "-m", "reset: moving to HEAD~", "HEAD", parent, &oid]), None, None)?
            }
            None if self.branch()?.is_none() => {
                return Err(refusal("failed", "This is the first commit, and you are not on a branch. Create a branch here first."));
            }
            None => self.run(self.command(&[], &["update-ref", "-d", "HEAD", &oid]), None, None)?,
        };
        if self.head()? != parent {
            let why = if done.code == 0 { CHANGED.to_owned() } else { done.ok().unwrap_err() };
            return Err(refusal("failed", why));
        }
        answer.undone = json!({"oid":oid, "subject":last["subject"], "message":last["message"]});
        Ok(())
    }
}

const NO_COMMIT: &str = "There is no commit yet.";
const UNDER_WAY: &str = "A merge or another operation is under way. Finish it first.";

/// How a long Git ended.
struct Ended {
    well: bool,
    stopped: bool,
    /// The last program that it started and that failed, with the name of the hook if it was one.
    failed: Option<Option<String>>,
}

const OUTSIDE: &str = "This file is outside the linked folder.";
const WHOLE: &str = "Git converts this file, so one change of it cannot be taken alone. Use the whole file.";

/// The lines of a text with what ends each, as the editor of the page counts them.
fn cut_lines(text: &[u8]) -> Vec<&[u8]> {
    let (mut found, mut from) = (Vec::new(), 0);
    for (i, byte) in text.iter().enumerate() {
        if *byte == b'\n' || *byte == b'\r' && text.get(i + 1) != Some(&b'\n') {
            found.push(&text[from..=i]);
            from = i + 1;
        }
    }
    found.push(&text[from..]); // empty after a last line break
    found
}

/// Whether `new` is `old` but for the lines `taken`. Only the end of a line that is the last one on a side may differ.
fn same_around(old: &[u8], new: &[u8], taken: (usize, usize)) -> bool {
    let (old, new) = (cut_lines(old), cut_lines(new));
    let (first, last) = taken;
    if first > last || last > old.len() || new.len() < first + old.len() - last {
        return false;
    }
    let bare = |line: &[u8]| line.iter().rposition(|b| !matches!(b, b'\n' | b'\r')).map_or(0, |i| i + 1);
    let same = |i: usize, j: usize| {
        old[i] == new[j] || (i + 1 == old.len() || j + 1 == new.len()) && old[i][..bare(old[i])] == new[j][..bare(new[j])]
    };
    (0..first).all(|i| same(i, i)) && (last..old.len()).all(|i| same(i, i + new.len() - old.len()))
}

const FULL: &str = "This is larger than what Square opens.";
const STAGED: &str = "The staged files changed since they were shown. Nothing was committed.";

#[derive(Default)]
struct Answer {
    done: Vec<String>,
    /// What a discard moved to the trash.
    trashed: Vec<String>,
    refused: Vec<Refusal>,
    output: Tail,
    commit: Value,
    /// The branch of now, after it was changed or created.
    branch: Value,
    /// The commit that was taken off the branch.
    undone: Value,
}

impl Answer {
    fn new(limit: usize) -> Self {
        Self { output: Tail::new(limit), ..Default::default() }
    }

    fn view(self) -> Value {
        let refused: Vec<_> = self.refused.iter().map(|r| json!({"path":r.path, "code":r.code, "note":r.note})).collect();
        let output = self.output.text();
        json!({"done":self.done, "trashed":self.trashed, "refused":refused, "commit":self.commit, "branch":self.branch, "undone":self.undone,
            "output":(!output.trim().is_empty()).then_some(output), "cut":self.output.cut})
    }
}

fn subject(message: &[u8]) -> String {
    let text = String::from_utf8_lossy(message);
    text.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().to_owned()
}

/// Entries for `update-index --index-info`. Mode 0 takes a path out. What goes comes first: a folder can take the name
/// of a file.
fn lines<'a>(entries: impl Iterator<Item = (&'a Entry, Option<&'a (String, String)>)>) -> Vec<u8> {
    let (mut gone, mut kept) = (Vec::new(), Vec::new());
    for (Entry { path, index, .. }, entry) in entries {
        match (entry, index) {
            (None, None) => (), // it is not there
            (None, Some((_, oid))) => gone.extend(format!("0 {}\t{path}\0", "0".repeat(oid.len())).bytes()),
            (Some((mode, oid)), _) => kept.extend(format!("{mode} {oid}\t{path}\0").bytes()),
        }
    }
    gone.extend(kept);
    gone
}

fn done<'a>(entries: impl Iterator<Item = &'a Entry>) -> Vec<String> {
    let mut seen = HashSet::new();
    entries.filter(|e| seen.insert(&e.item)).map(|e| e.item.clone()).collect()
}

/// The last program that this Git started and that failed, with the name of the hook if it was one. Git tells it in this
/// file whatever the language of its messages. The programs that a hook starts write there too, under a longer name.
fn last_failure(trace: &Path) -> Option<Option<String>> {
    let text = fs::read(trace).ok()?;
    let mut started: HashMap<i64, Option<String>> = HashMap::new();
    let mut last = None;
    for event in text.split(|b| *b == b'\n').filter_map(|l| serde_json::from_slice::<Value>(l).ok()) {
        let Some(id) = event["child_id"].as_i64().filter(|_| event["sid"].as_str().is_some_and(|s| !s.contains('/'))) else {
            continue;
        };
        if event["event"] == "child_start" {
            started.insert(id, event["hook_name"].as_str().map(str::to_owned));
        } else if event["event"] == "child_exit" && event["code"].as_i64().is_some_and(|code| code != 0) {
            last = Some(started.remove(&id).flatten());
        }
    }
    last
}

impl Session {
    /// Keep what a click on Git asks for, when the runtime redeems its ticket. It goes with this conversation, this
    /// link, these permissions, and serves once.
    pub(super) fn git_ticket(&mut self, id: &str, chat: &str, epoch: &str, scope: &Binding, request: &Value) -> Result<(), String> {
        let verb = request["verb"].as_str().unwrap_or("");
        if !verb.starts_with("git_") || matches!(verb, "git_status" | "git_diff") {
            return Ok(());
        }
        let mut asked = request.as_object().cloned().unwrap_or_default();
        if asked.remove("folder").as_ref().and_then(Value::as_str) != Some(&scope.revision) {
            return Err("This conversation is now linked to another folder. Try again.".into());
        }
        // Added to each request of the page (command_bridge.js).
        for name in ["panel", "page", "order", "drafts"] {
            asked.remove(name);
        }
        let act = serde_json::from_value(Value::Object(asked)).map_err(|_| "Invalid Git request.")?;
        // Those of an earlier link or of other permissions serve nothing any more.
        self.git.tickets.retain(|_, ticket| ticket.chat != chat || ticket.epoch == epoch);
        self.git.tickets.insert(
            id.to_owned(),
            Ticket {
                chat: chat.to_owned(),
                epoch: epoch.to_owned(),
                folder: scope.root.clone(),
                act,
            },
        );
        Ok(())
    }
}

enum Task {
    Read(Reading),
    Act(Act, Seen),
}

impl Commands {
    pub(super) fn git_request(&self, req: Request) -> Result<Value, String> {
        if req.action == "git_poll" {
            return self.git_poll(&req.id, &req.chat);
        }
        let mut s = self.inner.lock().unwrap();
        // Without a submission the runtime refuses the click itself: its ticket is forgotten.
        let ticket = (req.action == "git_act").then(|| s.git.tickets.remove(&req.id)).flatten();
        let submission = req.submission.ok_or("Missing Git request.")?;
        let (folder, task) = if req.action == "git_act" {
            let ticket = ticket.filter(|t| t.chat == req.chat).ok_or("Click again to do this.")?;
            let scope = s.context(&req.chat)?;
            if !scope.linked || scope.disconnected || s.epoch(&scope) != ticket.epoch {
                return Err("The linked folder or permissions changed. Nothing was done.".into());
            }
            let seen: Seen = serde_json::from_value(submission).map_err(|_| "Invalid Git request.")?;
            let items = match &ticket.act {
                Act::GitStage { items } | Act::GitUnstage { items } | Act::GitDiscard { items } | Act::GitCommit { all: Some(items), .. } => &items[..],
                _ => &[],
            };
            // One change goes alone, and with its text or for the runtime to write.
            let part = items.iter().any(|item| item.change.is_some());
            let whole = matches!(ticket.act, Act::GitCommit { .. }) || items.len() != 1 || seen.entries.len() > 1;
            let discards = matches!(ticket.act, Act::GitDiscard { .. });
            if part && (whole || discards && seen.entries.iter().any(|e| !e.text))
                || seen.entries.iter().any(|e| e.content.is_some() && (!part || discards))
            {
                return Err("Invalid Git request.".into());
            }
            // The runtime tells what it saw of the files that were clicked, and of no other.
            let asked: HashSet<_> = items.iter().map(|i| i.path.as_str()).collect();
            let plain = |e: &(String, String)| hexadecimal(&e.1) && e.0.len() == 6 && e.0.bytes().all(|b| b.is_ascii_digit());
            if seen.entries.iter().any(|e| {
                !asked.contains(e.item.as_str())
                    || e.path.contains('\0')
                    || !e.index.iter().chain(&e.head).all(plain)
            }) {
                return Err("Invalid Git request.".into());
            }
            (ticket.folder, Task::Act(ticket.act, seen))
        } else {
            let scope = s.context(&req.chat)?;
            if !scope.linked || scope.disconnected {
                return Err("Reconnect the original linked folder.".into());
            }
            // The folder is named: this conversation may have been linked to another one since.
            let mut asked = submission.as_object().cloned().unwrap_or_default();
            if asked.remove("folder").as_ref().and_then(Value::as_str) != Some(&scope.revision) {
                return Err("This conversation is now linked to another folder.".into());
            }
            let reading = serde_json::from_value(Value::Object(asked)).map_err(|_| "Invalid Git request.")?;
            (scope.root, Task::Read(reading))
        };
        if s.closed || req.id.is_empty() || s.git.jobs.contains_key(&req.id) {
            return Err("Invalid Git request.".into());
        }
        let job = Arc::new(Job {
            chat: req.chat,
            cancel: AtomicBool::new(false),
            progress: Mutex::new(Progress { since: now_ms(), ..Default::default() }),
        });
        let (commands, worker) = (self.clone(), job.clone());
        let (path_env, profile) = (s.path_env.clone(), s.profile.clone());
        s.workers.retain(|w| !w.is_finished());
        let thread = std::thread::Builder::new()
            .name("desktop-git".into())
            .spawn(move || {
                let answer = commands.git_work(&worker, folder, task, path_env, profile);
                let mut progress = worker.progress.lock().unwrap();
                progress.writing = None;
                progress.answer = Some(answer);
            })
            .map_err(|e| format!("Git could not start: {e}"))?;
        s.workers.push(thread);
        s.git.jobs.insert(req.id.clone(), job);
        Ok(json!({"id":req.id, "running":true}))
    }

    /// The answer, once. Until then it is running.
    fn git_poll(&self, id: &str, chat: &str) -> Result<Value, String> {
        let mut s = self.inner.lock().unwrap();
        let job = s.git.jobs.get(id).filter(|job| job.chat == chat).ok_or("No such Git operation.")?.clone();
        let answer = job.progress.lock().unwrap().answer.take();
        let Some(answer) = answer else {
            return Ok(json!({"id":id, "running":true}));
        };
        s.git.jobs.remove(id);
        Ok(json!({"id":id, "answer":answer?}))
    }

    /// The other operations under way in this repository, from any conversation.
    fn git_others(&self, job: &Job, repository: &Path) -> Vec<Arc<Job>> {
        let jobs: Vec<_> = self.inner.lock().unwrap().git.jobs.values().cloned().collect();
        jobs.into_iter()
            .filter(|other| !std::ptr::eq(&**other, job))
            .filter(|other| other.progress.lock().unwrap().repository.as_deref() == Some(repository))
            .collect()
    }

    /// One write at a time in a repository. A short one is waited for. One that can last is told at once.
    fn git_turn(&self, job: &Job, repository: &Path, long: bool) -> Result<(), Refusal> {
        loop {
            {
                // Under the session lock, so that two writes cannot both find the place free.
                let s = self.inner.lock().unwrap();
                let mut busy = None;
                for other in s.git.jobs.values().filter(|other| !std::ptr::eq(&***other, job)) {
                    let other = other.progress.lock().unwrap();
                    if other.repository.as_deref() == Some(repository) {
                        busy = busy.max(other.writing);
                    }
                }
                match busy {
                    None => {
                        job.progress.lock().unwrap().writing = Some(long);
                        return Ok(());
                    }
                    Some(true) => return Err(refusal("locked", RUNNING)),
                    Some(false) => (),
                }
            }
            if job.cancel.load(Ordering::Acquire) {
                return Err(refusal("stopped", STOPPED));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn git_work(&self, job: &Job, folder: Folder, task: Task, path_env: String, profile: PathBuf) -> Result<Value, String> {
        let reading = matches!(task, Task::Read(Reading::Status { .. }));
        let unavailable = |note: String| match reading {
            true => Ok(json!({"state":"unavailable", "note":note})),
            false => Err(note),
        };
        let place = match find(&folder) {
            Ok(Some(place)) => place,
            Ok(None) if reading => return Ok(json!({"state":"none"})),
            Ok(None) => return Err("This folder is not in a Git repository.".into()),
            Err(note) => return unavailable(note),
        };
        let repository = place.git.clone();
        job.progress.lock().unwrap().repository = Some(repository.clone());
        let others = self.git_others(job, &repository);
        let ours = others.iter().any(|other| other.progress.lock().unwrap().writing.is_some());
        let running = others.iter().find_map(|other| {
            let other = other.progress.lock().unwrap();
            (other.writing == Some(true))
                .then(|| json!({"since":other.since as u64, "output":other.output.text()}))
        });
        let rebased = ["rebase-merge", "rebase-apply"]
            .iter()
            .find_map(|dir| pointer(&place.git.join(dir).join("head-name")));
        let known = json!({"top":place.top.path, "prefix":place.prefix, "operation":place.operation(),
            "elsewhere":place.elsewhere(&folder), "running":running,
            "rebased":rebased,
            // What Square runs itself takes the index for a moment too.
            "locked":place.locked().filter(|_| !ours)});
        if let Task::Act(Act::GitStop {}, _) = task {
            // A reading goes on, unless it is all there is to stop: a filter can last too.
            for other in others {
                if !ours || other.progress.lock().unwrap().writing.is_some() {
                    other.cancel.store(true, Ordering::Release);
                }
            }
            return Ok(Answer::default().view());
        }
        if let Task::Act(Act::GitUndo { .. }, _) = task {
            return Ok(Answer::default().view()); // the click was real and serves once: the runtime does the rest
        }
        let limit = match &task {
            Task::Act(_, seen) => seen.limit,
            Task::Read(Reading::Blob { limit, .. }) => *limit,
            Task::Read(Reading::Status { limit }) => limit.unwrap_or(usize::MAX),
            Task::Read(_) => usize::MAX, // no program of the repository runs for these
        };
        job.progress.lock().unwrap().output.limit = limit;
        let work = match Work::new(job, place, folder, path_env, profile, limit) {
            Ok(work) => work,
            Err(note) => return unavailable(note),
        };
        let mut answer = Answer::new(limit);
        // Nothing of the repository's runs before this answer.
        let trusted = match &task {
            Task::Act(Act::GitTrust { programs }, _) => {
                answer.refused.extend(work.turn_on(programs.as_deref()).err());
                return Ok(answer.view());
            }
            _ => match work.trusted() {
                Ok(trusted) => trusted,
                Err(note) => return unavailable(note),
            },
        };
        let (act, seen) = match task {
            Task::Read(Reading::Status { .. }) => {
                let found = match trusted {
                    Some(true) => work.status(),
                    asked => {
                        // What the question is about: the answer names it. Without it there is no question to ask.
                        let (programs, note) = match work.programs() {
                            Ok(programs) => (Some(programs), None),
                            Err(note) => (None, Some(note)),
                        };
                        Ok(json!({"state":"untrusted", "changed":asked.is_some(), "programs":programs, "note":note}))
                    }
                };
                let mut found = found.or_else(unavailable)?;
                let all = found.as_object_mut().expect("an object");
                all.extend(known.as_object().expect("an object").clone());
                return Ok(found);
            }
            Task::Read(Reading::Blob { oid, path, limit, exact }) => {
                return match trusted {
                    Some(true) => work.blob(&oid, path.as_deref(), limit, exact),
                    _ => Err(TURN_ON.into()),
                }
            }
            Task::Read(what) => {
                return match (trusted, what) {
                    (Some(true), Reading::Branches {}) => work.branches(),
                    (Some(true), _) => work.last_commit(),
                    _ => Err(TURN_ON.into()),
                }
            }
            Task::Act(act, seen) => (act, seen),
        };
        let result = if trusted != Some(true) {
            Err(refusal("denied", TURN_ON))
        } else {
            let long = matches!(act, Act::GitCommit { .. } | Act::GitAmend { .. } | Act::GitSwitch { .. } | Act::GitBranch { .. });
            let turn = self.git_turn(job, &repository, long).and_then(|_| match work.trusted()? {
                // The wait took time: the programs that would run now may be others.
                Some(true) => Ok(()),
                _ => Err(refusal("denied", TURN_ON)),
            });
            turn.and_then(|_| match &act {
                Act::GitStage { items } | Act::GitUnstage { items } if items.iter().any(|item| item.change.is_some()) => {
                    let staging = matches!(act, Act::GitStage { .. });
                    let (Some(entry), Some(change)) = (seen.entries.first(), &items[0].change) else {
                        return Err(refusal("changed", CHANGED));
                    };
                    match work.part(entry, change, staging, &mut answer.output) {
                        Ok(()) => answer.done.push(entry.item.clone()),
                        Err(why) => answer.refused.push(Refusal { path: Some(entry.item.clone()), ..why }),
                    }
                    Ok(())
                }
                Act::GitStage { .. } => work.stage(&seen.entries, None, &mut answer.output).map(|(done, refused)| {
                    answer.done = done;
                    answer.refused = refused;
                }),
                Act::GitUnstage { .. } => work.unstage(&seen.entries).map(|(done, refused)| {
                    answer.done = done;
                    answer.refused = refused;
                }),
                Act::GitDiscard { .. } => work.discard(&seen.entries, &mut answer),
                Act::GitCommit { index, message, all } => {
                    let named: HashSet<_> = seen.entries.iter().map(|e| e.item.as_str()).collect();
                    // All of them, or no commit.
                    if all.iter().flatten().any(|item| !named.contains(item.path.as_str())) {
                        return Err(refusal("changed", CHANGED));
                    }
                    let entries = all.as_ref().map(|_| &seen.entries[..]);
                    work.commit(index, message, entries, None, &mut answer)
                }
                Act::GitAmend { index, message, pushed } => work.commit(index, message, None, Some(*pushed), &mut answer),
                Act::GitUncommit { index, pushed } => work.uncommit(index, *pushed, &mut answer),
                Act::GitSwitch { branch } => work.switch(branch, &seen.drafts, &mut answer),
                Act::GitBranch { branch, head } => work.create(branch, head.as_deref(), &mut answer),
                Act::GitTrust { .. } | Act::GitStop {} | Act::GitUndo { .. } => unreachable!("answered above"),
            })
        };
        if let Err(refusal) = result {
            answer.refused.push(refusal);
        }
        Ok(answer.view())
    }
}
