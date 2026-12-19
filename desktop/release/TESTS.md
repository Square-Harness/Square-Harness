# Desktop release verification

> These results belong to the desktop-linux revisions named below.
> Repeat the [candidate checks](HUMAN-TESTS.md) on the integrated revision
> before qualifying a platform for distribution.

## Integration handoff on 2026-12-07

**Next task at that handoff:** implement task 0 of [PLAN.md](PLAN.md#0-establish-the-linux-package-baseline). Check `cargo-about` first. The Linux native development packages are present. The packaged app has yet to be built and launched from this integration revision.

| Check | Evidence | Result |
| --- | --- | --- |
| Integration | Local branch `desktop-linux`, merge `cb1acaf`, parents `12705e0` (standalone) and `bec48d1` (main) | Both histories included. Resolved README, changelog and development guide conflicts. |
| Development host | Ubuntu 24.04.5 LTS, x86_64, kernel 7.0.0-44-generic, WebKitGTK 2.52.6, Rust 1.93.1, Node 22.23.2, npm 10.9.8 | Linux native dependencies from the existing desktop workflow are installed. `cargo-about` was absent from PATH. |
| Shared Python suite | Disposable export of the merged index, project Python 3.12, `python -m unittest discover -s tests -v`, local loopback enabled | 17 discovered, 16 passed, 1 skipped. The tester gateway check requires the optional gateway test dependency. |
| Frontend | Same snapshot, `npm ci --offline --no-fund --no-audit`, `npm test`, `npm run build`, recursive comparison with the merged `mathagent/gui/static/` | 4 passed. Type-check, production build and 123-package notices generation passed. Generated static tree matched. |
| TeX fixture inputs | `fixtures/latex/article.tex`, `slides.tex`, `fig.tex`, `bib.tex`, and `r.bib` | Inputs supplied for task 3. Compiles under the packaged application are pending. |

These are source integration checks. The inherited launcher targets DeepInfra and its current Python builder installs the research extra. A funded provider session, packaged self-test and desktop install are separate observations.

## Task 0 baseline on 2026-12-07

Source started at `de70b40` on `desktop-linux`. The binaries were built with
the `[research,office]` change from `63c8085` applied to that revision. The
commit also extends the builder's import check and documents the bundled
libraries. The same imports were verified from outside the checkout. The
fetch found no newer commits on `origin/main`.

### Development-host packages

Ubuntu 24.04.5 LTS, x86_64, kernel 7.0.0-44-generic, glibc 2.39, WebKitGTK
2.52.6, Rust/Cargo 1.93.1, Node 22.23.2, npm 10.9.8 and 761 GiB free before
the builds. The Linux native packages from the desktop workflow were installed.
The launcher references `GLIBC_2.39`. Ubuntu 22.04 compatibility and clean
Ubuntu 24.04 installation are pending.

The original artifacts were preserved in `desktop/.cache/task0-artifacts/`
when the release bundle directory was rebuilt.

| Package under `desktop/src-tauri/target/release/bundle/` | Bytes | SHA-256 |
| --- | ---: | --- |
| `deb/Square Harness_1.1.0_amd64.deb` | 45,400,962 | `83fd59f828c25ac781fd702d5efc97ad69ebca674b429f19f2874ab0888fa1e0` |
| `appimage/Square Harness_1.1.0_amd64.AppImage` | 121,698,808 | `d86dfc85163033fef838b6756d306d23ac3529fc35989a81efa678830e4bd875` |

Build commands, in order, from the checkout root. The temporary
installation directory for `cargo-about` was added to PATH for notices.

```sh
timeout 20m nice -n 10 cargo install --locked --jobs 2 cargo-about@0.9.3 --features cli --root /tmp/sqh-task0-tools
timeout 30m nice -n 10 desktop/build-backend.sh x86_64-unknown-linux-gnu
PATH=/tmp/sqh-task0-tools/bin:"$PATH" timeout 15m nice -n 10 desktop/build-notices.sh
cd desktop
timeout 10m nice -n 10 npm ci --no-fund --no-audit
APPIMAGE_EXTRACT_AND_RUN=1 CARGO_BUILD_JOBS=2 \
  timeout 60m nice -n 10 npx --no-install tauri build --bundles deb,appimage -- --locked
```

The Python archive matched its pinned SHA-256. From a working directory
outside the repository, the staged interpreter and the interpreters extracted
from both packages ran `-I -B -m mathagent --help` and imported `pypdf`
6.21.4, `docx` 1.2.0, `openpyxl` 3.1.5, `xlsxwriter` 3.3.5 and
`defusedxml` 0.7.1. The runtime reports CPython 3.12.16 and Square Harness
1.1.0. Both formats contain executable launchers and interpreters, the
DeepInfra helper, the Python license, the built web assets and frontend and
Rust third-party notices.

The Debian control file reports `square-harness` 1.1.0, `amd64`, section
`science`, priority `optional`, 127,081 KiB installed size and dependencies
`libwebkit2gtk-4.1-0, libgtk-3-0`. The application-menu entry passed
`desktop-file-validate`. Its `Exec` and icon name are
`square-harness-desktop`. The launcher and Python are mode 0755 in the package.
The AppImage and its extracted `AppRun` are executable. The native
`--appimage-mount` probe reported `fusermount: mount failed: Operation not
permitted` and exited 127. The host exposes `/dev/fuse` and FUSE 3 helper
binaries. Ubuntu 24.04's `libfuse2t64` package was absent. The default launch
also exited 127 in the offline test profile, reporting no suitable
`fusermount`. The built-in `--appimage-extract-and-run` completed the GUI
smoke test without a FUSE mount.

### Disposable desktop checks

The Debian package was extracted with `dpkg-deb --extract` and started with
`gio launch` on its packaged desktop entry. The AppImage used its executable
fallback above. Each format ran on a nested Xephyr/i3 display with fresh XDG
directories, a private D-Bus session and a loopback-only network namespace.
The work folder `Research Fixtures` contained a synthetic saved conversation,
Markdown and a one-page PDF paired with its TeX source. A disposable browser
handler captured URL handoffs without opening external pages.

| Scenario | Debian package | AppImage |
| --- | --- | --- |
| Choose a workspace with spaces and open without a model credential | Passed | Passed in extraction mode |
| Relaunch and reopen the saved conversation | Passed | Passed in extraction mode |
| Render the Gaussian integral in the conversation and view the paired PDF in the notebook | Passed | Passed in extraction mode |
| Native Workspace menu | Passed. Menu and Releases action | Passed. Menu and Releases action. Change Folder stopped the old child and returned to setup |
| Send setup and Releases HTTPS links to the browser handler | Passed | Passed in extraction mode |
| Send a saved conversation's HTTPS link to the browser handler | Failed. The handler received no URL | Failed with the same result |
| Download the PDF | Failed from the notebook Download icon. No Save As dialog appeared and the window stopped responding | Failed from the My files Download action with the same symptoms |
| Normal window close in a responsive session | Passed. Launcher, bundled Python and harness PID file disappeared | Passed in extraction mode. Launcher, bundled Python and harness PID file disappeared |
| Close after the Download freeze | Failed. Window close did not finish. Launcher TERM stopped the bundled child. The frozen launcher required KILL | Failed with the same result |
| Live DeepInfra sign-in or inference | Skipped. No capped credential was provided | Skipped for the same reason |

Reproduce the download defect by opening the fixture's paired PDF from
**My files** and choosing **Download** from the notebook, or by selecting the
PDF and using **Download** in **My files**. During the AppImage freeze, the
launcher main thread waited in `futex_do_wait`. The Linux download callback
uses the blocking GTK save dialog, which is the first code path to inspect.
For the link defect, click a Markdown HTTPS link in a saved Assistant reply
and compare the handler with **Workspace → Releases and Updates**.

### Shared checks and handoff

- `python -B -m unittest discover -s tests -v` in the project Python 3.12
  environment with the pinned gateway test dependency in a temporary directory.
  All 17 passed, including the Docker sandbox and gateway cases.
- `npm ci --no-fund --no-audit`, `npm test` and `npm run build` in a disposable
  export. All 8 frontend tests passed. Type-check and build passed, generated
  notices covered 123 packages, and the output matched the committed static
  tree. `bash -n desktop/build-backend.sh` and `git diff --check` passed.
- Changed `desktop/build-backend.sh`, the existing guides and changelog, and
  this record. The guides' desktop wording is ready for author review. The
  Linux build produced an untracked Tauri `linux-schema.json` identical to
  `desktop-schema.json`, which was removed after inspection.
- Next checkpoint is Louis's Task 0 review. Task 1 can use these development
  artifacts for packaging parity once approved. Keep both GUI defects open
  for Linux qualification. Retest on a clean Debian-package installation
  and a FUSE-enabled AppImage session, and build separately on Ubuntu 22.04.

## Linux download retest on 2026-12-07

Source `38e47ad` on `desktop-linux` adds the asynchronous Linux save chooser.
The original callback synchronously waited for an rfd GTK task that needed
the blocked GTK main loop. Wry also installs a default download handler even
when Tauri's callback is absent. The new handler uses WebKitGTK's asynchronous
destination decision before that default. The transfer keeps the WebView's
authenticated request and the same HTTP response.

Rebuilt the Rust notices and ran the locked Tauri build for `deb,appimage`
with two Cargo jobs and `APPIMAGE_EXTRACT_AND_RUN=1`. The download-only
artifacts are preserved in `desktop/.cache/download-fix-artifacts/`.

| Download-only artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| `Square Harness_1.1.0_amd64.deb` | 45,405,242 | `60aff708e39f44044d4ecd081dd1601a024687ac830bf464f37c90e6f1ee2232` |
| `Square Harness_1.1.0_amd64.AppImage` | 121,702,904 | `b806e66f6219d67e38b92b53da9e655ee439953b33e79c86afc7ace96107f131` |

Both development-host packages passed these checks in new offline profiles
on the same Ubuntu 24.04 host. The Debian package again used its own
desktop entry after extraction, and the AppImage used extraction mode.

- Opened a paired fixture PDF in the notebook and selected **Download**.
  **Save As** proposed `Fixture.pdf`. The saved bytes matched the original.
- Downloaded the same PDF through **My files**, chose `From files.pdf`, and
  compared its bytes with the original. They matched.
- Changed the suggested name in each entry point and cancelled. Neither
  destination appeared.
- Tried to replace a sentinel file. Declining GTK's confirmation preserved
  the sentinel. Confirming saved a byte-identical copy of the fixture.
- Closed the window after downloads. The launcher, bundled child and harness
  PID file disappeared.

The notebook, file list, Office output, research output and generated blob
download callers use the WebView download path. The file-list and notebook
PDF callers were exercised directly. The shared Python suite passed all 17
tests, and the frontend passed all 8 tests and its build. The generated web
assets matched the committed tree. No provider credential was used.

Two early automated starts produced competing children for the same
synthetic workspace, leaving the foreground launcher on its startup-error
page. I stopped the verified disposable child and retried. The recovered
sessions passed the download and normal shutdown checks. Startup admission
and browser handoff are separate from this download retest.

## Linux conversation-link and download retest on 2026-12-07

Source `9a8f911` on `desktop-linux` includes the download fix and disables the
opener plugin's injected click handler. That handler intercepted new-window
links in the harness, where the opener IPC call is unavailable. The native
navigation and new-window policy now receives those clicks. The allowed
origins and IPC permissions stayed the same.

Rebuilt both Ubuntu 24.04 development artifacts with the locked Tauri build
above, tested through the extracted Debian desktop entry and the AppImage
extraction launch, then recomputed the sizes and SHA-256 values.

| Current package under `desktop/src-tauri/target/release/bundle/` | Bytes | SHA-256 |
| --- | ---: | --- |
| `deb/Square Harness_1.1.0_amd64.deb` | 45,402,964 | `e851636480187dcce806b2d9cacecfd4cab003fe253bd8a931fcf02c0c56161a` |
| `appimage/Square Harness_1.1.0_amd64.AppImage` | 121,702,904 | `40c12a2172291b9bb1c63d993fef8103f22962223ed608891ba1c5fe6ecb9346` |

Both final packages passed the following in disposable, separate offline
profiles on the same host.

- The setup page's DeepInfra link, **Workspace → Releases and Updates**
  and an HTTPS link in a saved Assistant reply reached the simulated default
  browser. The browser handler received the expected URLs.
- A same-origin link in the saved reply opened a session-protected fixture
  PNG in a second app window. The handler received no loopback URL. Closing
  the related window left the main workspace available.
- The notebook and **My files** saved matching PDF bytes, accepted the
  suggested or renamed destination, and cancelled without creating the
  renamed destination. Declining overwrite preserved a sentinel file.
  Confirming overwrite replaced it with a byte-identical copy of the PDF.
- The packaged endpoint returned HTTP 401 for a loopback download request
  without the workspace cookie. The app saved the same PDF through its
  authenticated WebView session.
- Closing the main window removed the launcher, bundled child and PID file.
  The Debian retest also closed **Save As** through the window manager with
  a pending filename. It created no destination and the app then closed
  normally.

The complete Python and frontend checks passed for the download change.
This follow-up changed the native launcher and documentation. No web
assets changed. Clean package installs, a FUSE-mounted AppImage, Ubuntu
22.04 and macOS checks remain pending. Live DeepInfra was skipped because
no capped credential was provided.

## Package qualification matrix

Use one row per artifact and OS. Record exact version, revision and SHA-256 with each result. Fill cells with passed, failed (issue), skipped (reason), or pending. Complete the Linux development-host baseline before the clean-machine runs.

| OS / artifact | Build | Clean desktop install and open | Model and saved work | Managed TeX and Lab plot | Update and reopen |
| --- | --- | --- | --- | --- | --- |
| Ubuntu 22.04 x86_64, deb | Pending | Pending | Pending | Pending | Pending |
| Ubuntu 22.04 x86_64, AppImage | Pending | Pending | Pending | Pending | Pending |
| Ubuntu 24.04 x86_64, deb | Pending | Pending | Pending | Pending | Pending |
| Ubuntu 24.04 x86_64, AppImage | Pending | Pending | Pending | Pending | Pending |
| macOS 14+, Apple silicon DMG | CI pending for merged revision | Deferred, no Mac available | Deferred | CI pending, GUI deferred | Deferred |
| macOS 14+, Intel DMG | CI pending for merged revision | Deferred, no Mac available | Deferred | CI pending, GUI deferred | Deferred |

For macOS, record the runner OS separately from the minimum OS claimed by the app. A newer runner can supply useful build and self-test evidence while leaving macOS 14 and the first browser-downloaded DMG launch open.

## Run record template

Append an entry after each task. Keep sensitive logs and test workspaces private.

| Field | Record |
| --- | --- |
| Task, date, revision and format | Include dirty-tree changes if testing an uncommitted build. |
| Environment | OS, architecture, build host vs. test host, kernel/WebKit version or Mac model, clean or reused profile, relevant prerequisites. |
| Package | Filename, size, SHA-256 and CI job or local build command. |
| Reproduction | Entry point, commands or desktop actions, synthetic inputs and expected result. |
| Observations | Actual result per scenario, exit status, artifact opened, and whether save/reopen worked. |
| Failure or skip | Exact sanitized diagnostic, effect on users, next action, owner and required resource. |
| Handoff | Files changed, verification still open, checkpoint decision if applicable and next runnable task. |

## Single-session startup fix and Task 1 repeatable Rust packaging on 2026-12-07

**Source:** started at `6634d9d` on `desktop-linux`. An interrupted run had
left the launcher state machine, the Cargo workspace, `xtask`, the wheel locks,
the workflow and the documentation uncommitted. This run inspected those edits,
formatted the Rust workspace, removed the legacy scripts, verified the build and
packages, and records the result here. The ending revision is the commit that
contains this record.

**Environment:** Ubuntu 24.04.5 LTS development host, x86_64, kernel
7.0.0-44-generic, glibc 2.39, WebKitGTK 2.52.6, 22 CPUs and 743 GiB free.
Rust/Cargo 1.93.1 (rustfmt 1.8.0-stable), Node 22.23.2, npm 10.9.8. Prebuilt
`cargo-about` 0.9.3, `cargo-tauri` 2.12.6 and the pinned archive/wheel cache
were on `PATH`. These are development-host artifacts; the Ubuntu 22.04 build
and clean-machine qualification remain open.

### Changes

- **Launcher:** replaced the shared `AtomicBool`/`Condvar` runner with a `Phase`
  state machine (`Idle`, `Active`, `Pausing`, `Quitting`, `Exiting`) driven on
  the GUI thread. `start_harness` claims a start before yielding, `Harness::start`
  returns a `Running` handle whose supervisor owns the child, and stop requests
  are queued to that supervisor. `settings::lock_profile` holds an exclusive
  `flock` on `launcher.lock` under the private profile, so a second launcher,
  even with a separate D-Bus session, is refused. `shellpath` reads only the
  bytes already available from the login shell. Orphan detection now requires a
  session leader (`getpgid == pid`), parent `1` and the bundled interpreter's
  exact `-I -B -u -m mathagent --gui` command.
- **Packaging:** added the `desktop/` Cargo workspace (`src-tauri`, `xtask`), the
  `cargo xtask` alias, a single `desktop/Cargo.lock`, per-target hash-pinned wheel
  locks in `desktop/locks/` and the `xtask` implementations of `python`,
  `notices`, `version`, `package` and `check`. Removed `build-backend.sh`,
  `build-notices.sh`, `release-version.py`, `desktop/package.json`,
  `desktop/package-lock.json` and the stale `desktop/node_modules` ignore entry.
  The desktop workflow pins Rust 1.93.1 and tauri-cli 2.12.6, runs
  `cargo test --locked -p xtask` and `cargo xtask package`, and drops the desktop
  Node setup. Developer error strings now point at
  `cargo xtask python <target>`.

### Commands and results

| Check | Command | Result |
| --- | --- | --- |
| Format | `cargo fmt --all -- --check` after `cargo fmt --all` | Clean. |
| Workspace tests | `cargo test --workspace --locked` from `desktop/` | Pass. No launcher unit tests are defined; 3 `xtask` tests pass: corrupt download preserves the previous cache entry, candidate version mapping, and numerical wheel-lock parity with `mathagent/numerics/docker/requirements.lock`. |
| Version | `cargo xtask version`; `cargo xtask version --tag v1.1.0` | `1.1.0`; the tag matches. A nonmatching tag fails as intended. |
| Relocated check | `cargo xtask check` | `Bundled Python imports and plot passed`. |
| Notices | `cargo xtask notices` | Staged `LICENSE.md`, `NOTICE.txt`, `README.txt` and a 459,791-byte `THIRD-PARTY-RUST.txt`. |
| Cache reuse | `cargo xtask python x86_64-unknown-linux-gnu` | Passed. The archive kept its 16:05 mtime, all 31 cached wheels were reused, and imports, an Agg PNG and `-m mathagent --help` passed. |
| Package build | `APPIMAGE_EXTRACT_AND_RUN=1 cargo xtask package x86_64-unknown-linux-gnu` | Exit 0 after the formatting and error-string edits; rebuilt both bundles and their SHA-256 files. |

### Packages

| File under `desktop/dist/x86_64-unknown-linux-gnu/` | Bytes | SHA-256 |
| --- | ---: | --- |
| `Square-Harness-1.1.0-Linux-x86_64.deb` | 163,782,656 | `eb028e3a2dcbb6d7aefb4f0851c948f0d4d6c2d5d7a6b7f8e67ce9ee47e15fbe` |
| `Square-Harness-1.1.0-Linux-x86_64.AppImage` | 231,176,696 | `47c75fc8d3bbbc7d188620f31b82812b88c0d72e969f26b3e06d7ae02ada0e58` |

`sha256sum -c *.sha256` passed for both. `dpkg-deb -I` reports
`square-harness` 1.1.0, `amd64`, section `science`, priority `optional`,
497,507 KiB installed size and dependencies `libwebkit2gtk-4.1-0, libgtk-3-0`.
The package contains the 3.12.16 interpreter, 159 native `.so` files under
`site-packages`, `mathagent/gui/static` including its
`THIRD-PARTY-NOTICES.txt`, the DeepInfra helper, and the legal README, LICENSE,
NOTICE and Rust notices. The AppImage extracts cleanly; FUSE mounting is still
unavailable on this host.

### Relocated runtime check

Extracted the new Debian package under `/tmp`, cleared `PYTHONPATH`, and ran its
interpreter from that directory. It reported CPython 3.12.16, imported
`pypdf`, `docx`, `openpyxl`, `xlsxwriter`, `defusedxml`, NumPy, SciPy, SymPy,
mpmath, Pillow, `ssl` and `certifi`, generated an Agg PNG and ran
`-m mathagent --help`.

### Startup race checks

The interrupted run exercised the fix on the extracted Debian package built at
21:27 (launcher SHA-256 `eb8525fab15f4c7263141303bb5be23bc4201e5967a44b85916a39855b01ebb8`)
under Xephyr/i3 with fresh profiles, a private D-Bus session and a
loopback-only namespace. Logs are in `/tmp/sqh-task0-tools/gui/start-*`.

| Scenario | Result |
| --- | --- |
| 12 rapid **Open** clicks and a same-bus second launch | One harness started; the PID and start count did not change. |
| Independent desktop bus for the same profile | Refused with `Square Harness already uses this desktop profile`; the owned child was untouched. |
| Window close during the delayed PATH probe | No bundled Python spawned, no PID file remained, and the launcher exited. |
| Change Folder during startup | The pending child was cancelled; a later start opened exactly one harness. |
| Failed start while an independent harness held the workspace | The independent harness kept its PID and working directory; **Start again** opened the local harness after the lock cleared. |
| Synthetic saved conversation | Byte-identical after every case. |

This run did not alter the startup state machine. It re-formatted the Rust
workspace, updated two developer-facing error strings, and rebuilt the packages;
the GUI scenarios were not repeated against the rebuilt binary. Include them in
the clean-install qualification.

### Shared checks

- `python -B -m unittest discover -s tests -v` with the project Python 3.12
  environment: 17 run, 16 passed, 1 skipped (the optional gateway test
  dependency).
- From `frontend/`: `npm ci --no-fund --no-audit` (155 packages), `npm test`
  (8 passed) and `npm run build` (type-check, production build and 123-package
  notices). `git status mathagent/gui/static` stayed clean.
- `git diff --check` passed.

### Remaining and handoff

- Open: build on Ubuntu 22.04; clean Ubuntu 24.04 installation; FUSE-mounted
  AppImage; macOS arm64/x64 CI jobs; live provider sign-in (no capped credential
  was provided); repeat the startup race on a clean install.
- Task 1 acceptance on the development host: both Linux packages, notices and
  checksums; a second build reused the verified cache; a damaged download was
  rejected; the packaged interpreter imports the numerical stack and Office
  extras. macOS CI status is not yet available.
- Next: task 2, **Connect OpenRouter and define the launch contract**, in
  [PLAN.md](PLAN.md#2-connect-openrouter-and-define-the-launch-contract).

## Task 2: OpenRouter connection, launch contract and offline self-test on 2026-12-08

**Source:** started at `b23f6da` on `desktop-linux`. The ending revision is the
commit containing this record.

**Environment:** Ubuntu 24.04.5 LTS development host, x86_64, kernel
7.0.0-44-generic, glibc 2.39, WebKitGTK 2.52.6, Rust/Cargo 1.93.1, Node 22.23.2,
npm 10.9.8. Prebuilt `cargo-about` 0.9.3 and `cargo-tauri` 2.12.6 on `PATH`.
No live provider credential or funded account was used.

### Changes

- **Launch contract (`mathagent/desktop_launch.json`, `mathagent/desktop_launch.py`):**
  added schema v1 contract defining `127.0.0.1`, `Open: http://`, OpenRouter
  harness arguments (`--gui --no-browser --gui-host 127.0.0.1 --backend openai
  --api-profile openrouter --allow-remote-model --assistant-concurrency 5`),
  `OPENROUTER_API_KEY_FILE`, scrubbed credential/hosted variables and
  desktop-only switches. Included in wheel (`pyproject.toml`) and sdist
  (`MANIFEST.in`), validated by `cargo xtask check`, loaded by Rust
  (`desktop/src-tauri/src/contract.rs`), and shared with
  `scripts/start-deepinfra.py` for its OpenRouter route while keeping DeepInfra,
  local Qwen and CLI overrides intact.
- **OpenRouter PKCE & paste-key connect (`desktop/src-tauri/src/openrouter.rs`,
  `desktop/pages/{index.html,app.js,app.css}`):** binds `127.0.0.1:0` first,
  generates fresh PKCE S256 verifier + `state`, opens `https://openrouter.ai/auth`
  with suggested `$10` limit and `90-days` lifetime, ignores unrelated loopback
  requests, validates `/callback` and `state`, closes the listener on completion,
  cancel, refusal or timeout, and exchanges the one-use code over HTTPS via
  `python -m mathagent.desktop_launch` (stdin/stdout JSON, respecting
  `SSL_CERT_FILE`). Includes paste-and-validate fallback, credit/usage readout,
  reconnect, forget and offline workspace access. A failed replacement leaves
  any working prior connection intact.
- **Key storage, runtime key file, redaction & DeepInfra cleanup
  (`desktop/src-tauri/src/{secret,settings,logfile,harness,main}.rs`,
  `desktop/src-tauri/build.rs`, `desktop/src-tauri/tauri.conf.json`,
  `desktop/xtask/src/python.rs`):** stores keys in Linux Secret Service (`zbus`)
  or macOS Keychain (`/usr/bin/security -i` via stdin), falling back to an atomic
  mode-0600 file inside a mode-0700 directory. Passes only a per-launch mode-0600
  runtime key file (`OPENROUTER_API_KEY_FILE`) that is unlinked on stop/drop and
  cleaned up when stale. Redacts `token=`, `code=`, `code_verifier=`, `Bearer`
  and `sk-or-` keys in `logfile.rs`. Preserves `workspace` and `ca_file` from
  older `settings.json` files while refusing legacy DeepInfra credentials.
  Removed `desktop/src-tauri/src/mint.rs`, `desktop/helper/mint.py`,
  `resources/helper/` packaging and build-time `mathagent/deepinfra.py` parsing.
  Added `/desktop/src-tauri/gen/schemas/linux-schema.json` to `.gitignore`.
- **Packaged offline `--self-test` (`desktop/src-tauri/src/selftest.rs`):** runs
  before GUI window startup in a disposable profile and workspace with a fake
  OpenRouter key, verifies 401 unauthenticated rejection, authenticated
  `/api/status` (`openrouter` profile, non-empty `model_choices`, workspace match)
  and `/api/settings`, private log permissions and redaction, clean shutdown, and
  PID/runtime-key/scratch cleanup.

### Commands and results

| Check | Command | Result |
| --- | --- | --- |
| Format | `cargo fmt --all -- --check` from `desktop/` | Clean. |
| Workspace tests | `cargo test --workspace --locked` from `desktop/` | Pass: 13 launcher tests (contract, redaction, PKCE URL, loopback callback success/unrelated-path/bad-state/refusal/cancel/timeout, legacy settings migration, fallback `0700`/`0600` file, failed replacement preservation, reconnect across restart, runtime-key/stale cleanup, startup-failure cleanup) + 3 `xtask` tests. |
| Bundled Python & notices | `cargo xtask python x86_64-unknown-linux-gnu`; `cargo xtask notices`; `cargo xtask check` | Passed; verified installed `desktop_launch.json` resource and relocated numerical + Office + Agg plot checks; removed `resources/helper/`. |
| Packaged offline self-test | `cargo build --locked -p square-harness-desktop && ./target/debug/square-harness-desktop --self-test` | Passed with zero provider charges (openrouter contract, 401 unauth, `/api/status`, `/api/settings`, log redaction, shutdown, cleanup). |
| OpenRouter provider mocks | Bundled `python3.12 -I -B` mock suite against `mathagent.desktop_launch` | Passed: exchange + key/credits readout, expired/reused code refusal, invalid key format + 401 rejection, empty balance and exhausted key-limit warnings. |
| Shared Python suite | `python -B -m unittest discover -s tests -v` | 17 run, 16 passed, 1 skipped (optional gateway test dependency), including `test_openrouter` and `test_gui`. |
| Frontend | `npm test` and `npm run build` in `frontend/` | 8 passed; typecheck, production build and 123-package notices clean; `mathagent/gui/static/` unchanged. |
| Diff hygiene | `git diff --check` | Clean. |

### Remaining and handoff

- Pending GUI / live checks: interactive browser OAuth sign-in with a separately
  authorized, low-credit OpenRouter account; macOS Keychain test on macOS 14+;
  rebuilding `.deb`/`.AppImage` bundles on Ubuntu 22.04 and running `--self-test`
  on installed packages (CI wiring in task 6).
- Next: task 3, **Provision TinyTeX and compile real documents**, in
  [PLAN.md](PLAN.md#3-provision-tinytex-and-compile-real-documents).

### Review of task 2 on 2026-12-08

Rechecked at `a21eaf9` before task 3: `cargo fmt --all -- --check` clean,
`cargo test --workspace --locked` 13 + 3 passed, `--self-test` passed on the
debug binary, Python suite 17 run, 1 skipped.

Compared the sign-in with OpenRouter's OAuth PKCE guide and API reference
(read 2026-12-08). Documented and matching: `code_challenge` with `S256`,
`state` returned unchanged on the callback, `key_label`, `limit` (positive,
below 1,000,000 USD, at most two decimals), `expiration` (the eight values in
`VALID_EXPIRATIONS`), `POST /api/v1/auth/keys` with `code`, `code_verifier`
and `code_challenge_method`, and `GET /api/v1/key` fields. The guide promises
`localhost` callbacks on any port and does not mention `127.0.0.1`, so the
callback URL is now `http://localhost:<port>/callback`; the listener stays
bound to `127.0.0.1`. Not documented: a denial parameter (a refused sign-in
may simply never call back, which ends in the 5-minute timeout) and whether
OpenRouter checks the callback host. Only the authorized live sign-in can
settle both.

Plan acceptance items still unproven: unavailable Secret Service on a real
desktop session, the GUI and CLI keeping their own provider choices, and a
queued turn keeping its model. On macOS the key is stored through
`/usr/bin/security`, so the keychain item trusts that tool rather than the app
signature; an ad-hoc signed update should not prompt again, and any process
of the same user can read the item, as with an unlocked Secret Service.

## Task 3: TinyTeX provisioning and real document compiles on 2026-12-08

**Source:** started at `cd1bb63` on `desktop-linux`; the ending revision is the
commit containing this record. **Environment:** the Ubuntu 24.04.5 development
host of task 2 (kernel 7.0.0-44-generic, Rust 1.93.1), with an older system TeX
Live in `/usr/bin` (including `biber`, `latexmk`, `tlmgr`) that the checks must
not use. No credential, no provider call.

### Facts checked first

- TinyTeX `v2026.12.04` (latest release on 2026-12-08). `TinyTeX-1` assets are
  `.tar.xz`; the GitHub-published SHA-256 of the Linux x86_64, Linux arm64 and
  darwin archives is pinned in `desktop/src-tauri/src/tex.rs`. The Linux archive
  re-hashed locally to the same value. It has one top folder `.TinyTeX/`,
  6,411 files, 661 folders, 53 relative symbolic links that stay inside the
  tree, no hard links. Unpacked: 187 MB; after the seed packages: 242–252 MB.
- Package server `https://tlnet.yihui.org`, signature-checked by tlmgr with the
  system `gpg` ("verified"). Without network tlmgr reports
  `TLPDB::from_file could not get texlive.tlpdb` or uses a cached index and
  then `download_file failed` while **exiting 0**; the resolver therefore
  checks the file itself after an installation.
- Error forms seen on a bare TinyTeX: `File 'x.cls' not found` (beamer,
  standalone), `File 'x.sty' not found` (biblatex), `Package babel Error:
  Unknown option 'english'` (resolved through `english.ldf`), and biblatex's
  `Please (re)run Biber` with no `biber` in the tree. `tlmgr search --global
  --file /name` resolves each in under 2 s; `article.cls` also matches
  `latex-base-dev`, so `-dev` packages are skipped.

### Changes

- **Rust (`desktop/src-tauri/src/tex.rs`, `main.rs`, `harness.rs`,
  `settings.rs`, `selftest.rs`):** background preparation of the pinned
  TinyTeX-1 in `<app data>/tinytex`: download with `ureq` (rustls with ring;
  trust roots = CA setting, else inherited `SSL_CERT_FILE`, else certifi;
  proxies from the environment), SHA-256 check, verified archive kept in
  `downloads/` until ready; unpack with `lzma-rust2` + `tar` into
  `tinytex.staging` with every entry checked (one top folder, no absolute or
  `..` path, links that stay inside, no hard links or devices); Perl preflight;
  seed packages with tlmgr (with `update --self` and, after TeX Live's yearly
  change, the frozen `tlnet-final` of the tree's year as fallbacks); swap with
  the previous tree, test compile in place, then the `.square-ready` marker;
  an interrupted swap is finished or undone at the next start. One lock,
  `tinytex.lock`, shared with the harness. The harness child gets
  `tinytex/bin/<platform>` first on PATH and `SQUARE_TEX_AUTOINSTALL=1`, or
  neither when `settings.json` has `"tex": "system"`. Workspace menu: **LaTeX
  Status**, **Install LaTeX Again**; the folder page shows the state and offers
  the system-LaTeX choice; the start page shows the state while preparing.
  `.deb` depends on `perl`.
- **Python (`mathagent/texlive.py`, `mathagent/writeup.py`):**
  `compile_latex` now retries after installing the package of the first
  missing file (class, package, font metric, Babel language, BibTeX style, or
  Biber), within the caller's deadline, in a new scratch folder, at most once
  per file, under the shared lock, cancellable. A failed or impossible
  installation adds one sentence to the compile errors. Off unless
  `SQUARE_TEX_AUTOINSTALL=1` and `tlmgr` belongs to a tree the user can write:
  the system `/usr/bin/tlmgr` is never used.
- Docs: guide (desktop LaTeX, menu, uninstall; also fixed task-2 leftovers:
  DeepInfra in the privacy line, macOS 13 → 14, the old menu name),
  llm-install (files, troubleshooting), llm-development (module table, desktop
  row), changelog.

### Commands and results

| Check | Command or fixture | Result |
| --- | --- | --- |
| Format and unit tests | `cargo fmt --all -- --check`; `cargo test --workspace --locked` | Clean; 18 + 3 passed, 2 live tests ignored by default. New: unpack accepts a normal tree and refuses `..`, absolute, escaping-link, absolute-link, hard-link and two-top-folder archives; recovery restores the last working tree or finishes a swap; the lock is exclusive and cancellable. |
| Live preparation | `TINYTEX_TEST_CERTS=<certifi> cargo test -p square-harness-desktop prepares_the_pinned_tinytex -- --ignored` | Passed in 26 s: download, check, unpack, 16 seed packages including biber, swap, test compile, marker; staging, old tree and archive removed; a second call does nothing. |
| Interruptions and offline | same, `interruptions_and_offline_keep_the_last_working_tree --test-threads 1` | Passed in 70 s: interrupted download leaves no tree and no partial file; interrupted package install keeps the verified archive; the retry reuses it; an upgrade interrupted during its packages keeps the working tree and its marker; offline (unreachable proxy) with the archive cached fails at the packages with "the TeX Live package server could not be reached", without it at the download, the working tree kept both times; a ready tree needs no network. |
| Fixtures, managed TeX with seeds | `latexmk -norc -pdf` on copies of `fixtures/latex/` with the TinyTeX `bin` first and `/usr/bin/biber` present | `article.tex` with SyncTeX (25,676-byte PDF, `article.synctex.gz`), `slides.tex` (28,407), `fig.tex` (1,149), `bib.tex` + `r.bib` (30,856, bibliography resolved by TinyTeX's biber). |
| Fixtures from bare TinyTeX | `compile_latex` with `SQUARE_TEX_AUTOINSTALL=1` | All four compile. The article installed 12 packages in 38 s (babel-english, babel-french, mathtools, enumitem, needspace, listings, ulem, bbm-macros, pgf, tikz-cd, cleveref, bbm); slides installed beamer, the figure standalone, the bibliography biblatex then biber. A second run installs nothing (1 s each). |
| Resolver edge cases | fresh bare tree, `compile_latex` | Off: no installation. System TeX only: `/usr/bin/tlmgr` ignored. Unknown package: one sentence, no installation. Offline: "could not be reached", no false "Installed". Lock held by another process: waits, then "did not finish in time" at the 25 s deadline. Cancel during `tlmgr install`: `KeyboardInterrupt` in 0.6 s, no tlmgr left, the next install works. |
| In-app compile, harness server | bundled Python rebuilt with `cargo xtask python x86_64-unknown-linux-gnu`; harness started with the contract arguments, bare TinyTeX first on PATH; `POST /api/files/compile` | `article.tex` 40 s (installs), `bib.tex` 8 s, `slides.tex` 3 s, `edit me.tex` (space in the name) 1 s, all with PDFs; an edited source rebuilds its PDF; a source with a nonexistent package keeps the previous PDF and the source, with the reason; SyncTeX forward search answers; the harness exits 0. |
| Package build | `cargo xtask package x86_64-unknown-linux-gnu` (4 min 40 s) | `Square-Harness-1.1.0-Linux-x86_64.deb` 165,251,486 bytes, SHA-256 `8c73c562573c4e12b17586bd3126100afa33da4bcd504f0ea79db2e4a9ed34e3`; AppImage 232,524,280 bytes, SHA-256 `9a4bbdf765bdb09124d28a4c5170fbe01b7186fb22480ecc3bbd2d25ff853eab` (development-host artifacts, built before the last two text fixes below). `dpkg-deb -I`: `Depends: perl, libwebkit2gtk-4.1-0, libgtk-3-0`. Extracted package: `--self-test` passed. |
| Desktop window | extracted `.deb` binary on a nested Xephyr display, disposable profiles, private D-Bus session | Fresh profile: the folder page showed "Unpacking LaTeX: 28%" at 4 s and "LaTeX is ready (TinyTeX v2026.12.04, 242 MB)" at 22 s. Saved workspace and key: the interface opened at 6 s while LaTeX was still preparing; the harness had the TinyTeX `bin` first on PATH and `SQUARE_TEX_AUTOINSTALL=1`; after "LaTeX is ready", **Compile** in the file viewer built the Beamer PDF and showed it. Workspace menu and the LaTeX Status dialog read correctly. |
| Shared checks | Python suite; `cargo xtask notices` (cargo-about 0.9.3); `cargo xtask check`; `git diff --check` | 17 run, 1 skipped; notices regenerated with the new crates; bundled interpreter check passed; clean. Frontend untouched. |

Two text fixes after the package build, checked by `cargo test` and
`node --check` only: a full stop after the percentage on the pages, and the log
prefix of tlmgr lines (`LaTeX setup:` instead of a doubled `tlmgr:`).

### Remaining and handoff

- Not run: the write-up entry point (needs a model and a funded key); a
  network that inspects TLS with its own CA (tlmgr gets `SSL_CERT_FILE`, not
  observed); macOS (the darwin pin and `universal-darwin` folder name are not
  yet confirmed on a Mac or Mac CI; macOS has no `gpg`, so tlmgr there reports
  "not verified" unless one is installed); Ubuntu 22.04 and a clean install;
  the AppImage on a system without Perl; TeX Live's yearly change (frozen
  repository fallback written, test once around April).
- **Checkpoint:** the plan asks for Louis's review here, before task 4
  (Python Lab on Linux).

## Tasks 4–6 and task 7 preparation on 2026-12-08

Revisions `02e2b0b` (helper), `3171e1a` (local executor), `419653f` and `d6ea522`
(security review fixes), `2175115` and `4cc1e02` (Lab status, signed updates),
`e9e2668` (1.1.1rc1 preparation, docs, human checklists), on `desktop-linux`.
Development host: Ubuntu, Linux 7.0, Landlock ABI 8, x86_64.

### Task 4: the sandbox helper (`desktop/sandbox`)

`sqh-sandbox run|probe` confines one job: Landlock (read the system runtime and
the bundle, read/write the private scratch folder without execute; TCP, signals
and abstract sockets scoped on ABI 6) and seccomp, rlimits, CPU affinity, its own
process group, polling of memory (Pss), processes and disk, a wall deadline, and
removal of every process at the end. macOS: deny-default Seatbelt profile through
`sandbox-exec`, libproc accounting, setsid escapees found with `sandbox_check`.

An independent security review (read-only, before the fixes) found nine issues;
all are fixed with one test each:

| Finding | Fix |
| --- | --- |
| chmod/chown/xattr/utime/truncate on paths reach the user's files (Landlock does not check them) | These calls report success without effect; `truncate(path)` refused; template copy without chmod. |
| prlimit/setpriority/scheduler/ioprio on other processes; `kill(0)` | Caller only; own group, helper and its parent never signalled. |
| Job processes outliving a killed helper | The executor always clears the run's process group. |
| Disk bypasses: deleted-but-open files, memfd, over-deep trees, inode floods | Deleted files held open counted; memfd and inotify refused; deep trees and every entry count. |
| `shutil.rmtree` RecursionError breaking Lab for good | Fallback to `rm -rf`. |
| `/proc/<driver>` readable (host network tables, pipe reopen) | Not readable; runner uses `PR_GET_NO_NEW_PRIVS`. |
| x32 system calls bypass the filter | Refused first by a raw BPF prefilter. |
| macOS: `setsid` + double fork escapes tracking | `sandbox_check` against the run's scratch folder, every 8th poll and at the end. |
| macOS: broad sysctl reads, global POSIX semaphores | Hardware/OS sysctls only; semaphores under `/mp-`. |
| macOS: other processes' arguments and environment (`KERN_PROCARGS2`) | Seatbelt allows `process-info*` even under `deny default` (CI showed another process's environment); now denied except within the sandbox. |

Also: before Landlock ABI 6 the job's signal calls go to the helper (seccomp
user notification) and reach only the job's process group.

| Check | Result |
| --- | --- |
| `SQH_REQUIRE_PYTHON=1 cargo test -p sqh-sandbox` (bundled Python 3.12) | 17 passed: probe; shared scratch refused; numerical stack and plot; outside files, folders, network refused; fixed environment; memory, fork bomb, disk, single file, deadline, cancel, concurrency; modes/limits/priorities (14 escape attempts); deleted files; deep tree; new session; signals answered by the helper (`--vet-signals`). |
| CI `sandbox-ubuntu-22.04` and `sandbox-ubuntu-24.04` (plain Python 3.12 from setup-python) | Passed (run 48041255314 and later). |
| CI `sandbox-macos-arm64` (macOS 26.7, Apple chip) and `sandbox-macos-x64` (macOS 15.7, Intel) | Passed in run 48045269911 (`a3b05ab`): probe ok with every check refused, 14 tests (the Linux-only ones skipped). Two fixes found on CI: dyld must read the root folder itself (`file-read-data` on `/`; without it every program aborted), and the `process-info*` deny above. `kill(-1)` returns success under Seatbelt but a watcher outside the sandbox received nothing (`desktop/sandbox/ci/seatbelt-diagnose.sh`, run 48044787641), so the test requires its refusal on Linux only. |

### Task 5: the local executor (`mathagent/numerics/local.py`)

`SQUARE_NUMERICS_BACKEND=local` (set by the launcher only) or
`--python-backend local`; Docker stays the default, and without a working
helper the sandbox is unavailable, never unconfined.

| Check | Result |
| --- | --- |
| Parity fixture, local vs Docker (`square-harness/python-numerics:3-desktop-test` built from this branch) | Seeded results and artifacts identical (mean −0.028891550996, `hist.png` 640×480, `values.csv`); scalar, error, timeout, memory, process and disk limits, network and home refused, cancel in 1.5 s, concurrency 2, no leftovers. Runs take 0.3–0.4 s with the Matplotlib cache template. |
| After the security fixes | Same fixture unchanged; a 1,500-deep tree is removed and the next run works. |
| `test_python_sandbox` against the rebuilt test image | Passed. Docker users must rebuild their image (runner digest changed). |
| Python suite | 17 run, 2 skipped (gateway dependency; Docker image digest of the default tag). |
| Known differences | No `/dev/shm`: `multiprocessing` pools fail. Disk sampled every 0.2 s (one file capped by RLIMIT_FSIZE). |

### Task 6

1. **Capability reporting.** `/api/status` has `python_lab` (`backend`,
   `state`, `reason`); the launcher runs the helper's probe at start and shows
   it on the folder page and in **Workspace → Python Lab Status**; normal
   servers keep Docker.
2. **Signed updates.** `tauri-plugin-updater` 2.14.1 for the AppImage and the
   Mac app, `requireSignedVersion`, key and endpoint at package time,
   `cargo xtask feed` checks every signature. Local test with a disposable key
   and a feed on 127.0.0.1 (nested Xephyr display, disposable profile; the user
   namespace for a loopback-only network is now refused by AppArmor, so the
   profile used the system LaTeX to avoid downloads):

   | Scenario | Result |
   | --- | --- |
   | `Square-Harness-1.1.0-Linux-x86_64.AppImage` (233,712,120 bytes, SHA-256 `14f85e94…3946`) with the work open, **Check for Updates…** | "1.1.1-rc.1 is available (you have 1.1.0)"; download and signature check; **Restart Now** stopped the harness, replaced the AppImage in place (now SHA-256 `1c601c01…d50c`, the new build) and started 1.1.1-rc.1; a second check says it is the latest. |
   | Feed unreachable | "Could not check for updates: error sending request…", Releases offered. |
   | Package altered by one byte | "The signature verification failed", nothing changed (hash still `14f85e94…`). |
   | `.deb` copy, build without key | Point to the `.deb` / the Releases page (code paths; to observe in the human tests). |

   The restarted process lost the test's private D-Bus session
   (`dbus-run-session` ends with its first child), which does not happen in a
   desktop session.
3. **CI.** `desktop.yml` builds on pushes to `desktop-linux`, runs the
   launcher's tests with `SQH_REQUIRE_PYTHON=1`, self-tests the installed
   `.dmg`/`.deb`, and runs the quick sandbox job on both Macs and Ubuntu
   22.04/24.04. Run 48045269911 (`a3b05ab`, 2026-12-08) passed every job: the
   three packages were built and verified, and the installed app's
   `--self-test` passed on macOS 26.7 (Apple chip), macOS 15.7 (Intel) and
   Ubuntu, each with "Python Lab sandbox: confined" (every probe check
   refused). Its artifacts are the packages for the human tests (kept until
   2027-03-08).
4. **macOS.** The Seatbelt helper passes on both CI Macs (above) but is
   untested on a real Mac with the app (Vincent's step 3 and 7); the
   callback-socket fix (`5f81317`) passed on macOS CI.

### Task 7 preparation

Version 1.1.1rc1 (`mathagent/__init__.py`, `CITATION.cff`, frontend
`1.1.1-rc.1`); guide, install and development guides, README and changelog
updated for the desktop Python Lab and updates; `HUMAN-TESTS.md` holds the
checklists for Louis (Linux) and Vincent (Mac). No tag, release or merge.
Local packages: `Square-Harness-1.1.1-rc.1-Linux-x86_64.deb` 117,407,198 bytes
(SHA-256 `01392ee1…39df`) and `.AppImage` 233,728,504 bytes (`1c601c01…d50c`),
signed with the disposable key, built before `d6ea522`.
