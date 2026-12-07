# Desktop release verification

## Handoff on 2026-12-07

**Next task:** implement task 0 of [PLAN.md](PLAN.md#0-establish-the-linux-package-baseline). Check `cargo-about` first. The Linux native development packages are present. The packaged app has yet to be built and launched from this integration revision.

| Check | Evidence | Result |
| --- | --- | --- |
| Integration | Local branch `desktop-linux`, merge `cb1acaf`, parents `12705e0` (standalone) and `bec48d1` (main) | Both histories included. Resolved README, changelog and development guide conflicts. |
| Development host | Ubuntu 24.04.5 LTS, x86_64, kernel 7.0.0-44-generic, WebKitGTK 2.52.6, Rust 1.93.1, Node 22.23.2, npm 10.9.8 | Linux native dependencies from the existing desktop workflow are installed. `cargo-about` was absent from PATH. |
| Shared Python suite | Disposable export of the merged index, project Python 3.12, `python -m unittest discover -s tests -v`, local loopback enabled | 17 discovered, 16 passed, 1 skipped. The tester gateway check requires the optional gateway test dependency. |
| Frontend | Same snapshot, `npm ci --offline --no-fund --no-audit`, `npm test`, `npm run build`, recursive comparison with the merged `mathagent/gui/static/` | 4 passed. Type-check, production build and 123-package notices generation passed. Generated static tree matched. |
| TeX fixture inputs | `fixtures/latex/article.tex`, `slides.tex`, `fig.tex`, `bib.tex`, and `r.bib` | Inputs supplied for task 3. Compiles under the packaged application are pending. |

These are source integration checks. The inherited launcher targets DeepInfra and its current Python builder installs the research extra. A funded provider session, packaged self-test and desktop install are separate observations.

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
