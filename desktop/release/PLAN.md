# Square Harness desktop release implementation plan

> Historical plan for the desktop-linux branch. For the integrated build
> use the [current development guide](../../docs/llm-development.md) and
> [candidate checklist](HUMAN-TESTS.md). The launch, permission and
> installation defaults below describe the earlier work.

The first delivery is a Linux x86_64 preview that a researcher can install, connect to OpenRouter, use to produce a PDF and a Python Lab plot, close, and reopen with their work intact. Target Ubuntu 22.04 and 24.04 with both a Debian package and an AppImage. Keep the two macOS DMG builds for Apple silicon and Intel, with macOS 14 as the intended minimum. Physical Mac testing is deferred. Linux development can proceed independently.

## Start here

Work in the checkout for `desktop-linux`. It integrates the standalone launcher at `12705e0` with main at `bec48d1`. The current launcher still starts DeepInfra, has a bundled Python, and opens the existing web interface. Its build scripts predate Office support. The tasks below describe future work. [TESTS.md](TESTS.md) records what has actually run.

Give each GPT-6.2 Sol agent one numbered task at a time. This prompt works from the repository root.

> Implement task N in desktop/release/PLAN.md on desktop-linux. Read AGENTS.md, the applicable rules in docs/llm-development.md, and desktop/release/TESTS.md first. Inspect the existing callers before editing. Run the task's acceptance checks, record the revision, environment, outcomes and remaining failures in TESTS.md, then hand off the next runnable task. Use a disposable workspace and synthetic documents. Report separately any check that needs a GUI, funded credential, hosted CI or real Mac.

At the start of each session run `git branch --show-current`, `git status --short --branch` and `git log -3 --oneline`. Continue from the recorded revision and inspect pending edits before working. Run heavy builds and tests sequentially with `nice` and a timeout. Stage explicit paths. Follow the project’s fetch, review and publishing rules. Keep keys, generated packages, private logs, workspaces and downloaded toolchains out of Git. The agreed review checkpoints are after tasks 0, 3 and 5. A pending Mac check belongs in the platform matrix, and does not hold a Linux task open.

Use the existing project checks before handoff. From the root, run `python -m unittest discover -s tests` with the project environment. From `frontend/`, run `npm ci`, `npm test`, and `npm run build` sequentially and inspect `mathagent/gui/static/`. After introducing the Rust workspace run `cargo fmt --all -- --check` and `cargo test --workspace --locked` from `desktop/` with the required bundle inputs present. Use the existing suites, packaged self-test and focused manual fixtures for verification. Follow the repository rule on adding Python suite cases. Record whether each result came from source, a relocated bundle, an installed package or a clean machine.

### Directory map

| Area | Responsibility |
| --- | --- |
| `desktop/pages/` | Trusted local first-launch and recovery pages. Keep launcher IPC scoped to these pages. |
| `desktop/src-tauri/src/` | Native window, menus, provider connection, runtime supervision, paths, private logs, provisioning and updates. Extend existing modules where appropriate. |
| `desktop/release/` | This handoff, the test record and four reproducible TeX inputs in `fixtures/latex/`. Compile copies in scratch space. |
| `desktop/` build scripts, `src-tauri/Cargo.toml`, `.github/workflows/desktop.yml` | Existing packaging entry points. Task 1 introduces the Cargo workspace, xtask and lock files. |
| `mathagent/`, `frontend/`, `scripts/` | Shared model catalog, CLI, GUI, compile paths, numerical policy, runner and self-host launchers. Preserve the existing web and terminal routes. |

## 0. Establish the Linux package baseline

**Input:** the merged checkout. **Deliverable:** two identifiable Linux packages, a baseline record, and a list of defects reproducible from the installed app.

1. Record OS, architecture, tool versions, WebKitGTK version and free space. Follow the dependency list in `.github/workflows/desktop.yml`. Install its pinned `cargo-about` if missing. The local machine is Ubuntu 24.04. Build separately on the supported Ubuntu 22.04 baseline before claiming compatibility there.
2. Update the install argument in `desktop/build-backend.sh` from `[research]` to `[research,office]`. Check the **bundled interpreter** imports `pypdf`, `docx`, `openpyxl`, `xlsxwriter`, `defusedxml` and starts `-m mathagent --help` from outside the repository. Confirm built interface assets and third-party notices are present.
3. Use the existing builders for the first measurement. From the repository root, run the following sequentially. If the native host is newer than the minimum, label these as development-host artifacts.

   ```sh
   cargo install --locked cargo-about@0.9.3 --features cli
   timeout 30m nice -n 10 desktop/build-backend.sh x86_64-unknown-linux-gnu
   timeout 15m nice -n 10 desktop/build-notices.sh
   cd desktop
   npm ci --no-fund --no-audit
   timeout 60m nice -n 10 npx --no-install tauri build --bundles deb,appimage
   ```

4. Record filename, bytes and SHA-256 from the release bundle directory. Inspect the Debian package dependencies, application menu entry, resources and executable permissions. Start each format through its normal user entry point in a disposable desktop profile. Check folder selection, reopen, math rendering, workspace menus, PDF viewing, downloads, external links opening in the browser, shutdown and child cleanup. Record any AppImage launch prerequisites.
5. Test the inherited DeepInfra flow only if a capped test credential has been provided for this purpose. Record a skipped live call explicitly. Do not spend money to prove the package starts. Share the baseline with Louis at the agreed checkpoint.

## 1. Make the Rust build repeatable

**Depends on 0.** Work in `desktop/`, `desktop/src-tauri/`, the build workflow and ignore rules. Keep the current scripts available until parity is demonstrated.

1. Add a Cargo workspace with `src-tauri` and `xtask`, a single authoritative workspace lock and an alias usable from `desktop/`. Document the new commands there once implemented. Account for the new Cargo target directory in resource discovery, artifact collection and ignores.
2. Implement `cargo xtask python <target>`, `notices`, `version`, `package <target>` and `check`. Preserve the existing interpreter/version pins, per-target checksums, isolated runtime, extra CA support, compiled assets and macOS nested-signature handling. Build into a temporary directory on the destination filesystem. Verify before replacing a usable bundle. Report actionable fetch, integrity, unpack and import failures.
3. Derive a wheel lock for the bundled Python ABI and each target using the versions in `mathagent/numerics/docker/requirements.lock`. Pin transitive wheels and their hashes. Resolve Linux wheels against the declared glibc baseline and macOS wheels against the target architecture and 14.0 deployment floor. Verify each wheel is available before deleting an existing bundle. Stage the project wheel separately from hash-enforced dependency installation. Include the runner and a writable-runtime strategy for the plotting font cache.
4. Exercise imports, an Agg plot and the CLI from the **relocated** interpreter without the source tree, a system Python, or runtime pip. Preserve Python, native libraries and frontend notices, and generate Rust notices from the effective workspace lock. Measure compressed and installed size by target.
5. Match `mathagent.__version__`, release tag, package metadata and update ordering, including prerelease-to-final upgrades. Emit per-asset SHA-256 files. Set both macOS deployment settings to 14.0. Switch the desktop workflow to pinned Rust tooling and remove the superseded packaging scripts, desktop npm dependencies and desktop setup-node step after equivalent artifacts pass. The React frontend retains its own Node build.

**Acceptance.** A clean Linux build produces both packages, notices and checksums. A second build reuses verified cache entries. Damaged downloads are rejected. The packaged interpreter imports the numerical stack and Office extras. For macOS, record the status of each architecture's CI job when available.

## 2. Connect OpenRouter and define the launch contract

**Depends on 1.** Start in `desktop/src-tauri/src/{main,harness,settings,mint,logfile,webview}.rs`, `desktop/src-tauri/build.rs`, `desktop/pages/`, `mathagent/openrouter.py` and `scripts/start-deepinfra.py`.

1. Add packaged `mathagent/desktop_launch.json` with a schema version. Define the shared loopback bind, ready-line prefix, hosted backend/profile, key-file variable, environment cleanup and desktop feature switches. Include it in wheel and sdist and verify the installed resource. Read it in Rust and share common OpenRouter arguments with the existing Python launcher while preserving that launcher's opt-in for remote access, user overrides, DeepInfra and local routes. Preserve the catalog, model picker, existing pricing policy and per-turn model selection.
2. Implement **Connect OpenRouter** in trusted setup UI. Validate the provider's current OAuth contract before wiring it up. Bind a random loopback port first, generate a fresh PKCE S256 verifier and state, launch the system browser, validate callback path/state and exchange the one-use code over HTTPS. Handle unrelated callbacks, cancellation, timeout, provider refusal and retry. Close the listener on completion. Offer paste-and-validate as fallback. Present a suggested $10 limit and 90-day lifetime and read back actual limits and usage from the provider. Explain the account credit requirement and what content the chosen provider receives.
3. Use Linux Secret Service and macOS Keychain. If keychain storage is unavailable, use atomic writes, private directory mode 0700 and file mode 0600. Pass only a private runtime key-file path to the harness. Remove owned stale runtime files and redact credentials, authorization codes and workspace pairing URLs from logs. Add reconnect, show credit and forget actions. Keep offline access to saved work. Preserve existing workspace and CA settings when loading an older settings file. An old DeepInfra token cannot authorize OpenRouter; show the connection page and keep the workspace. Remove desktop minting code, copied helper resource, stale packaging references and DeepInfra-specific Rust build-time model parsing together.
4. Add a packaged `--self-test` entry before normal window startup. In a disposable workspace, start the actual bundled harness with a fake credential, capture its readiness message privately, authenticate to the local status/settings endpoints, and shut it down. Verify child exit and scratch cleanup on timeout or startup failure. Add authenticated Lab and TeX probes when those tasks land. Separate provider mocks and a separately authorized, low-credit real sign-in from the offline test.

Contract details to verify against the merged CLI are `--gui --no-browser --gui-host 127.0.0.1 --backend openai --api-profile openrouter --allow-remote-model --assistant-concurrency 5`, the runtime `--workspace` and port, the `Open: http://` readiness line and `OPENROUTER_API_KEY_FILE`. Resolve the default model from the shared catalog. Pass `SQUARE_TEX_AUTOINSTALL=1` for managed TeX and `SQUARE_NUMERICS_BACKEND=local` plus an absolute `SQUARE_SANDBOX_HELPER` for local Lab when those implementations exist. Scope these switches to the desktop child. The terminal, hosted workers and other providers keep their existing defaults.

**Acceptance.** Demonstrate success, bad state, expired or reused code, invalid key, empty balance, unavailable keychain and reconnect after restart. A failed replacement leaves a usable prior connection intact. Verify the GUI and CLI still use their own saved provider choices and a queued turn retains its model. Show the real binary starting and stopping with zero provider charges in the offline test.

## 3. Provision TinyTeX and compile real documents

**Depends on 2.** Rust owns installation under app data. Python owns compile integration in `mathagent/writeup.py` and its actual callers in referee, document, revision, slide and figure paths.

1. Pin a TinyTeX-1 archive and SHA-256 per platform. Fetch via the app's CA configuration. Validate integrity and archive entries, then extract into an app-owned staging directory. Install the seed packages below and perform a real compile before marking a version ready. Serialize installers, preserve the last working install through interruption or a failed upgrade, and retry from the menu or next launch. Record progress, failure reason, version and disk usage. The rest of the interface should open while TeX is preparing.
2. Start the seed list with `babel-english babel-french hyphen-french beamer standalone biblatex biber mathtools enumitem needspace listings ulem bbm-macros bbm tikz-cd cleveref`. Prefer the managed TeX binaries, including the matching biber. Offer an explicit system-TeX choice. Record the Debian Perl dependency and AppImage preflight. Use the matching TeX Live year's verified repository, including a frozen archive after annual rollover.
3. Add a shared missing-package resolver gated by `SQUARE_TEX_AUTOINSTALL=1` for managed TinyTeX. Parse the compiler log for missing style/class/bibliography files, missing TFM names and Babel language diagnostics. Resolve exact names through the trusted package index, invoke tlmgr with argument arrays, lock installations, honor compile cancellation and deadlines, and try each candidate once. Retry in a clean compile scratch area. Preserve user sources, edits, existing PDFs and the normal build/replace confirmation. Surface unresolved diagnostics and an explicit recovery action.
4. Copy the fixtures in `fixtures/latex/` into a temporary build directory. Compile `article.tex` with SyncTeX, `slides.tex`, `fig.tex`, and `bib.tex` alongside `r.bib`. Confirm nonempty PDFs, a SyncTeX sidecar, and a resolved bibliography. Test from bare TinyTeX, after a cached restart, offline, after an interrupted install, and with an unrelated system biber available. Exercise the write-up and notebook entry points for the saved PDF.

**Acceptance.** Record each fixture's result and one end-to-end in-app compile. A failed package install preserves the editable document and previously accepted PDF. Review with Louis before moving to Python Lab.

## 4. Contain Python Lab on Linux

**Depends on 1 for the numerical bundle; deliver after the task 3 checkpoint.** Add a packaged Rust helper, e.g. `sqh-sandbox`. Its trusted parent supplies the packaged interpreter, runner, private scratch and existing policy limits. The helper is an implementation dependency of the app.

1. Establish the filesystem and process access that the packaged numerical stack needs. Restrict writes to per-run scratch, grant read access to required runtime resources, clear inherited credentials and desktop-session environment, close extraneous file descriptors and prevent new privileges. Use Landlock and seccomp on Linux and make network access unavailable. Keep workspace inputs explicit and staged. Return a distinct unavailable reason if required controls cannot be enforced.
2. Enforce CPU, elapsed time, memory, processes, file size and output allowances from the current numerics policy. Account for the entire job and its descendants. Distinguish cancellation, deadline, resource exhaustion and unsupported kernel in the result. Probes must exercise the effective restrictions on the host. A failed probe disables the local feature.
3. Use benign fixtures and disposable sentinel files to check that an experiment can read its inputs and write a plot, and that private files, unrelated writes and network access are denied. Exercise bounded allocation, timeout, cancellation, concurrent jobs and cleanup using controlled fixtures. Record OS, kernel, ABI and bundled library versions. Re-run the positive path under the restrictions with NumPy, SciPy, SymPy, mpmath and Matplotlib.

**Acceptance.** An installed helper passes the positive and denial checks under the intended Linux kernels. A missing helper or insufficient OS support produces an actionable unavailable capability. The app can still open existing work in that state.

## 5. Integrate the local executor and prove parity

**Depends on 4.** Inspect `mathagent/numerics/{__init__,executor,session,policy,admission,artifacts}.py`, `numerics/docker/runner.py`, CLI, GUI and workers. Trace their real method calls before defining the local backend.

1. Parameterize the runner's work, output and collection roots. Keep Docker's defaults and its protocol; preserve relative output behavior. Check for Linux-specific setup inside the Python runner when adding macOS support. Introduce `LocalExecutor` behind the existing executor API, reuse result decoding, artifact validation, policy and scheduler, and replace Docker-specific capability checks in callers.
2. Select local for the desktop contract. Preserve the existing default for web and terminal and the settings of saved jobs. Explicit local selection fails closed when the helper is unavailable. Use per-run private scratch and clean only app-owned stale runs, accounting for concurrently active instances. Preserve evidence, digests, cancellation and reproducibility information across a restart.
3. From Python Lab and an automatic Sanity check, verify a scalar, a plot, admission, cancellation, memory-limit reporting and recovery. Compare the same seeded fixture and artifact schema with Docker when available. Run with Docker absent and a limited kernel separately. Add the positive installed-helper check to the desktop self-test.

**Acceptance.** A clean Linux install without Docker produces a viewable plot and can reopen its saved experiment. Existing Docker checks still pass on a Docker-capable host. Record target-specific skips and have Louis review the Lab evidence.

## 6. Implement updates, capability reporting and CI

**Depends on 2–5.** Extend the existing status/settings responses, UI and workflows.

1. Report TeX and Lab availability, preparation/failure state and recovery action from actual probes. Restrict desktop-only execution to the explicitly configured local launcher. Verify a normal remote or self-hosted server keeps its existing behavior. Keep the webview on the paired harness origin and retain the separation of local setup IPC.
2. Add Tauri's signed updater. Obtain the public verification key through the maintainer's release process. The private key belongs in the release secret store. Produce a verified feed with OS, architecture, version, asset URL and signature. Exercise a local signed test feed with a disposable key. Test an AppImage update from an older installed build, with work in progress, pause/resume, and recovery after interruption or an invalid signature. Use package-manager/manual download guidance for Debian. Keep workspace data separate from app and tool updates.
3. Add a normal Linux CI job that catches Python, frontend, packaging-data and contract changes by building and running the offline packaged self-test. Keep the full package matrix for release and relevant changes, with Linux built against its supported baseline. Publish candidate artifacts and their checksums separately per format/architecture. Make the release job honor the set of qualified platforms. Validate the updater feed and signatures before advertising an asset.
4. On macOS CI when available, build both architectures with the 14.0 floor. Implement and validate the Seatbelt helper, including child-tree cleanup and effective memory enforcement, under the same protocol as Linux. Confirm the bundled interpreter and numerical wheels work under confinement and compile the same four TeX fixtures. Inspect deployment targets and nested signatures. Imports on a newer runner establish compatibility with that runner only. Keep the oldest-supported-OS run and Finder/Gatekeeper first launch as open checks until observed.

**Acceptance.** CI reports architecture-specific evidence, installed-binary self-test, fixture outputs, update behavior and package checksums. A failed or pending Mac test can coexist with a Linux preview. Record the missing evidence explicitly before proposing public assets.

## 7. Qualify, document and release

**Depends on 6.** Use the platform matrix and run log in [TESTS.md](TESTS.md).

1. Use clean Ubuntu 22.04 and 24.04 desktop sessions without developer TeX, Docker, credentials or a pre-existing app cache. Start each package through the desktop, choose a workspace with spaces in its name, connect with a funded capped test key when authorized, send one small question, generate a PDF and a Lab plot, download a result, close during work and reopen. Check an update, offline reopen, and uninstall with a retained research folder. Record failures against the precise format and build. Never treat unpacking an artifact as a successful desktop install.
2. Update `docs/guide.md`, `docs/llm-install.md`, `docs/llm-development.md`, README and changelog for the observed user journey. Cover hosted model cost/privacy, first-use downloads, limits of offline operation, package prerequisites, key revocation, update and removal. Keep self-hosting first. Align the documented desktop provider, version and OS floor across package metadata and site copy. Ask the authors to reread outward-facing wording.
3. Have Vincent review Python and Thibault review Rust. Prepare `1.1.1rc1` with the repository's version source and prerelease mappings. Before any push, PR, public prerelease, final release or site update obtain the normal maintainer authorization for that action. Keep pending Mac assets out of the public Linux-qualified download set unless Louis explicitly chooses a clearly labeled preview. A Mac tester can later use the same flow from a browser-downloaded DMG, including first-launch approval, keychain, PDF, Lab, update and reopen on each supported architecture.

**Release evidence.** Link each offered asset to a checksum, tested revision, environment and recorded install. State which Mac CI checks ran and which human checks are deferred. Record known issues and the previous usable release for recovery.

## Handoff after each task

Record the task number, starting and ending revisions, files changed, commands actually run, test totals and skips, outstanding defects, and the next executable step. Keep source inputs in Git and compiled output in disposable directories or CI artifacts. If a necessary product decision changes scope, leave the concrete question and its effect on Linux delivery for Louis. Ordinary implementation choices belong with the assigned agent.
