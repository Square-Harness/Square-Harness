# Human tests of the desktop release candidate

Two testers, one per system: Louis on Linux, Vincent on a Mac. Each step says
what to do and what you should see. Write down anything else, with the step
number, the package file name and, when it helps, **Workspace → Show Log** (the
log hides keys and tokens; still read it before sharing).

The packages are test builds from GitHub Actions: not signed by Apple and
without the update key. That is expected (steps 2 and 10).
These installers use the regular application identifier. Use a separate
test account on the computer to avoid touching an existing profile.
Only a build with the Preview configuration has its own identifier.

Use a small test OpenRouter key with a spending limit (the app's **Connect
OpenRouter** suggests $10 and 90 days). Delete the key in the OpenRouter
dashboard after the tests.

## Getting the package

1. In **Actions → Desktop app**, find the latest successful package build
   for the exact candidate revision. If you need a new build, use **Run workflow**
   on the candidate branch. For an Intel Mac, select **Build only the legacy
   Intel Mac test package**. Download the matching file under **Artifacts**.

   | Computer | Artifact |
   | --- | --- |
   | Mac with an Apple chip (About This Mac shows "Chip") | `Square-Harness-macOS-Apple-silicon` |
   | Mac with an Intel processor (manual run only) | `Square-Harness-macOS-Intel` |
   | Linux x86_64 | `Square-Harness-Linux-x86_64` |

   You need to be signed in to GitHub to download. Unzip it, then check the
   checksum in a terminal, in the unzipped folder: `shasum -a 256 -c *.sha256`
   (Mac) or `sha256sum -c *.sha256` (Linux). Every line must say `OK`.

## Mac (Vincent)

2. **Install.** Open the `.dmg`, drag **Square Harness** to **Applications**,
   open it from Applications. macOS says it could not verify the app: click
   **Done**, then **System Settings → Privacy & Security → Open Anyway**, and
   confirm. The next launches must open directly.
   On an Apple-chip Mac, `lipo -archs "/Applications/Square Harness.app/Contents/MacOS/square-harness-desktop"`
   prints `arm64`.
3. **Folder.** Choose a new folder whose name contains a space, for example
   `~/SH test` (not in Documents, Desktop, Downloads or iCloud Drive). The
   folder page shows LaTeX and **Python Lab**. Check that Python Lab becomes
   ready without authorizing any LaTeX installation. Record the displayed
   version, build and revision. Check first launch and a relaunch without
   consent, including a profile created before this change. Neither should
   fetch TinyTeX, run its package manager or delete existing installations.
   If Python Lab says "Disabled", copy its reason: that is the most important result of the
   Mac test.
4. **OpenRouter.** **Connect OpenRouter**, sign in in the browser, come back.
   macOS may ask to let the app use the keychain: allow. **Workspace → OpenRouter Credit and Usage** shows the key's limit.
5. **A question.** Ask something short ("Prove that the square root of 2 is
   irrational"). An answer arrives.
6. **LaTeX.** Explicitly authorize managed downloads. Check that the
   LaTeX status reaches "ready" (the initial
   archive is about 55–70 MB). Then ask for a short write-up as a PDF, or
   create `test.tex` in the file explorer with a small document and press
   **Compile**: the PDF opens beside it.
7. **Python Lab.** Type `@python_lab plot sin(x) and cos(x) on [0, 2π] and
   give their integral over the interval`. A plot appears in the conversation,
   and the experiment is in the folder's records. Then, with `@python_lab`,
   ask it to run exactly this code and report what it prints:

   ```python
   import os, signal, socket
   for path in ['~/.ssh', '~/Documents', '~/Library/Keychains', '/Users']:
       try:
           print(path, os.listdir(os.path.expanduser(path))[:3])
       except Exception as e:
           print(path, 'refused', type(e).__name__)
   try:
       socket.create_connection(('example.com', 80), timeout=3); print('network OPEN')
   except Exception as e:
       print('network refused', type(e).__name__)
   try:
       os.kill(1, 0); print('signals OPEN')
   except Exception as e:
       print('signals refused', type(e).__name__)
   ```

   Every line must say `refused`. Any listing, `network OPEN` or `signals
   OPEN` is a failure: report it at once.
8. **Close during work.** Start a long request (an Investigate, or a Proof),
   quit the app with ⌘Q while it runs: the window says it is pausing, then
   closes. Reopen: the work is there and can be resumed.
9. **Offline.** Turn Wi-Fi off, open the app: your conversations open; a new
   question fails with a clear message. Turn Wi-Fi on again.
10. **Updates.** **Workspace → Check for Updates…** says that this build does not
    look for updates and offers the release page.
11. **Uninstall.** **Workspace → Model Provider… → Forget key** for each saved provider, quit, delete the
    app from Applications. Your folder (`~/SH test`) is still there. To remove
    everything else: `~/Library/Application Support/org.squareharness.desktop`.

If an Intel Mac is at hand, steps 2, 3 and 7 on it are the most useful.

## Linux (Louis)

Do steps 3 to 9 and 11 with the `.deb`, then with the AppImage (Linux paths:
the app's data is in `~/.local/share/org.squareharness.desktop`).

12. **.deb.** `sudo apt install ./Square-Harness-<version>-Linux-x86_64.deb`,
    start it from the applications menu.
13. **AppImage.** `chmod +x` it and run it. If it says FUSE is missing, install
    `libfuse2t64` or run it with `--appimage-extract-and-run`.
14. **Python Lab status on this kernel.** **Workspace → Python Lab Status**
    names the kernel and the Landlock ABI (on a kernel before 6.12 it adds
    "signals checked by the app"). Then repeat step 7 here.
15. **Signed update (AppImage).** Use two test versions signed with a
    disposable key and a local feed on `127.0.0.1`. Run the older version,
    start a long research task, then choose **Check for Updates…**,
    **Download** and restart. Check the new version in
    About and resume the paused research task.
    Repeat with a feed whose signature was altered: the dialog says the
    signature is not valid and nothing changes.
16. **Uninstall.** `sudo apt remove square-harness` (or delete the AppImage);
    the work folder stays.

## Release check

Use the packages of the draft release, on a computer or account that never had
Square Harness. On Linux, test the `.deb` and the AppImage. Write down the SHA-256 of
each file you installed.

1. Download the file with a browser and open it from there. On a Mac, macOS asks
   once whether to open it and never says that it cannot check the app. For a
   prerelease without Apple's certificate, use the commands of the runbook instead.
2. Connect a model, ask a question, link a disposable project, accept one edit
   and undo it.
3. Restart the computer. The link and the history of changes are still there.
4. Turn the network off and start the app. It opens without a message about updates.
5. Once the feed offers the new version, start the previous public version in another
   account and open some work. Choose **Later**, then **Check for Updates…** with a
   file unsaved. The app names that file before it restarts. In a second copy,
   choose **When I Quit** and press **⌘Q**. The next start is the new version.

## Both platforms before shipping

- Use an empty folder. Check **Open without a model**, including after a
  previous connection. Protect any original workspace and post-upgrade work
  separately when testing migration from older builds.
- With a dedicated Mistral test key and approved spending, check the list
  against the account. Pick one model, submit a short request, switch to
  another model during the turn, and verify both that turn and a later
  request. Exercise a tool, structured output, an image on a vision model,
  pause and resume. Confirm actual billed usage with the provider.
- Refresh the catalog, reject an invalid replacement, restart and verify
  the saved choice. Forget each provider independently. Test locked and
  unavailable keychains. Failed keychain writes must never leave a new
  credential file. Try **Until I quit Square** and verify a fresh launch
  needs a key. Test explicit unencrypted file storage separately and
  check owner-only access. Check logs for leaked credentials before sharing.
- With a synthetic desktop chat, open Feedback and check that tracing
  starts off. Repeat with a trace and inspect both local archives for
  provider secrets and raw command results. Verify there is no upload
  even with hosted feedback variables in the parent environment.
- Change back to system LaTeX and relaunch. Check that the existing
  managed installation remains on disk without updates or package downloads.
- Keep an unrelated sandboxed process active while cancelling a local job.
  Confirm the process survives and only the job’s descendants stop.
- Dictate (not on an Intel Mac). Click the microphone, accept the download, and
  allow the microphone when the system asks; if nothing records after that, click
  again and note it. Speak, press Space: the text is at the cursor and not sent.
  Then try Enter, Escape, two minutes of speech, unplugging or switching the
  microphone while speaking, and refusing the permission in the system settings.
  Afterwards no dictation process remains and the model's memory is free.

- With a saved provider in the regular profile, open a separate Preview
  build. Check the flat icon, new folder prompt, empty provider setup and
  independent restart. Forgetting a preview key leaves the regular profile
  intact. Test TinyTeX setup, repair and compilation of the release fixtures.

### Desktop commands

Ask for a new file inside a named subfolder with a short explanation in
chat. Try an explicit filename and a folder alone, inside and outside
a project. Compare the reply, result card and actual file. Try a collision
and a directory link. Existing files must survive. Ask for an explanation
without a file and confirm nothing is written.

Leave a command pending in **Ask first** and send a progress question. Check that
the Assistant answers before approval. Repeat during execution. Check
that the original command appears once, shows its purpose and permission
reason, and reports its result once. Try Deny, Pause and Stop. Waiting
on a background job must leave the job itself under its own Stop button.

Use a disposable project folder and a second empty folder outside it.
Use synthetic files and test repositories. Keep personal files, credentials
and authenticated remotes out of the checks. Record any unavailable
prerequisite separately on macOS and Linux.

- Start with **Commands: ask first** next to the message box. Request `pwd`.
  Verify one request under the Assistant's reply, in place of its command
  line, and the count of requests beside the command mode, in the active
  theme, without another window. Check a narrow window too.
  Switch chats and return. The proposal should still be pending in the
  original chat. Choose **Deny** and check its saved status.
- Open the **Commands: ask first** picker, check its scope, close it, then choose **Auto** and
  **Enable Auto**. Verify **Auto** in another chat in the same workspace.
  Send fresh requests using both Enter and the send button. Try `pwd`,
  `ls`, a text read, a search, `git status --short`, `git diff -- FILE` and,
  on Linux, `python3 --version`. For supported forms expect no prompt
  when the helper is ready. Open the line to inspect the command, its output,
  its folder, who allowed it and, for one that failed, its exit code. Check one
  line per job even for fast completions, repeated identical commands and after
  reload.
- Restart and check Auto with the same provider and key. Try a different
  key and another provider. Expect Auto. Check a keyless connection uses
  Ask temporarily. Reconnect with a key and verify Auto. Change the GitHub
  CLI login file with Auto enabled. Expect the next authenticated read to
  require review or renewal while a local inspection can still run.
- Add a hidden file, a fake credential file, symlinks, a hard link and
  an ignored visible file. Check the hidden file appears in automatic
  searches and the next three stay out. Do not rely on ignore rules for privacy. Try explicit private
  paths, an ungranted folder and a read followed by a write. Expect
  review or refusal. Deny these requests. A changed folder, altered script,
  stale request or simulated button click must never start a process.
- Verify a read pipeline, conditional sequence and filename search.
  Use an isolated home with unrelated folders, spaces and non-ASCII
  names. Check reads outside the workspace without additional controls.
  Verify that direct and recursive workspace reads include hidden project
  files and exclude private app storage, links and credentials. Check that
  a home search skips hidden entries. Check a mixed relative and
  absolute read and a sibling path, then one outside both roots.
- In Auto, use an isolated fake GitHub CLI. Verify literal search
  sequences and issue listings, including one invalid field. Require
  review before any operation if a later command would write, change
  hosts or use unsanctioned options. Do not send real account data.
- Enable Auto, then check an unlinked chat, an existing linked chat,
  a new composer and a second workspace. Check the reversible edit
  opt-in across linked folders before and after restart. Replace a linked
  folder and verify that it requires reconnection. Start a separate
  profile with only old folder grants and expect Ask. Test both themes.
  Selecting a mode without confirming must leave the saved mode intact.
- In the test workspace confirm **Enable full access**. Use only a
  harmless new request to write a disposable file. Verify the Full label,
  command trace and result without an approval card. Verify pending commands in
  another chat are cancelled on a mode change and running jobs continue.
  Check limited and resumed turns still require review. Restart and check
  Full returns in every eligible chat even with another provider and key.
  Choose Ask from a new chat. Verify Ask everywhere after restart. Check a
  failed removal warns about restart and offers **Clear saved access**.
  Run several commands. Expand the count, inspect one result and close
  the list. Check Stop, approvals and failed counts stay visible.
  Reopen the chat and verify saved results still expand.
  Use Files to browse storage, the folder name to reveal a linked
  checkout, and its arrow to change the link.
- In a linked chat attach a text specification and ask for an edit. Check
  that the Assistant can consult it after inspecting the project and that
  the change lands in the linked folder. Try attaching the same file to a
  snapshot review. Expect a request to remove it before sending.
- Use a temporary project with Full access. For an edit conditional on a
  proof, inspect the saved plan. When it records a required verdict that
  has not been reached, expect review before applying the edit or running
  a command. Decline it and verify the original file is intact.
- In a linked checkout ask for a plan, a repair with tests and a review
  in ordinary chat. Check live progress, expand a completed checklist,
  copy a plan and reopen a source passage. When the reply ends, each line it
  showed must still be there, in the same order. Verify that a plan never
  approves execution. Use the folder arrow and **Focus next message…**
  to require read-only planning under Full. Try sending before confirming.
  The message must wait for an explicit choice. Apply one part of an edit
  and compare its line with the file. Change that file in another program and
  look at the check that read it, then verify that **Undo…** preserves the
  other program's change. Open each edit from the number of files beside the
  command mode. Test narrow and wide layouts.
- In a disposable checkout, inspect local history, status and diff. Include
  an edited visible file, a tracked file missing from disk, a staged
  deletion, a hidden file and an ignored file. Compare against Git in the
  real checkout. Verify both visible deletions in status, each one in
  the corresponding diff, and no false deletions for filtered files.
  Check that an empty view is never treated as proof of a clean tree. Verify
  hooks and repository settings are absent in the restricted run.
- Run a small `python -m unittest` fixture that creates a marker. Verify
  the test sees only the filtered inputs and runtime, cannot use the network
  or write to the original workspace, and reports a failed assertion.
  Check the missing-helper path separately. A failed restricted run must
  never retry through the host shell without a decision. Recheck Python Lab.
- Paste a disposable public HTTPS repository URL from a supported service
  in this message. Request a plain clone into a new child folder. Check
  its contents and that submodules were not fetched. Repeat with an
  existing destination, a different URL, an SSH remote, extra options and
  a link supplied only by a file or earlier message. Check these require
  review or fail without overwriting anything. Deny pending requests.
- In **Auto**, request `printf 'sample\n' > sample.txt`. Review the whole
  script, purpose, model, reason for asking and folder. Deny it and verify
  neither folder changed. Ask again, select the second folder with
  **Change folder…** and choose **Run once**. Check only that folder
  gained the file and the workspace stayed selected.
- Request a background script that prints a line, sleeps for 60 seconds
  and prints another line. Approve once. Expand its line for live output,
  switch chats and return. Check only the original chat and model can
  retrieve it through `shell_status`. Switch to **Ask first** and
  verify the job continues and a fresh `pwd` now requires review. Wait for
  completion and check no automatic reply appeared. Repeat, cancel the
  wait, then use **Stop**. Check that the job’s process group stops, the
  final line is absent and unrelated work continues.
- Check long output retains the last line and shows a truncation notice.
  Try switching subfolders with a pending proposal or background job.
  Expect refusal and the original workspace to stay active. Attempt to
  delete the chat and its project after a reply with a job still running.
  Verify that deletion waits for completion or Stop. Clear the jobs, enable
  **Auto** and switch folders. Verify **Auto** in a new workspace and
  upon returning. Select **Full access**, quit and restart. Check **Full**,
  no live controls on saved jobs and no replay of a command.
  Confirm a saved background start without a final result still shows that
  the outcome is unavailable.
- Verify that a resumed turn, a supplied-sources-only request, an excluded file,
  disabled read permissions or a request sent only by HTTP cannot start
  an automatic command. Check that a browser has no desktop controls or
  HTTP approval operation. In offline-only Auto allow only isolated inspections.
  Verify sample markup appears as plain text.
- On a disposable server launched with `python -m mathagent --gui`, check
  that the API reports `allow_python: false`, the provider sees no
  `run_shell`, `github_read` or `shell_status`, and unsolicited calls are rejected
  without a prompt. Check that `--gui --python-backend local` is refused.
  Repeat with stale desktop environment variables and confirm Docker. Compare routing
  instructions and tools with the server baseline. Check each production
  launch configuration before rollout.

## What to report

Mark each step done, failed or not run. Include the exact build and what
you observed for each failure. Record the native chat checks separately
from the offline package self-test, which runs without a chat window.
