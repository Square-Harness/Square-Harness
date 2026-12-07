# Desktop release verification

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
