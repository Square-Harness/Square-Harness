# Human tests of the desktop release candidate (1.1.1rc1)

Two testers, one per system: Louis on Linux, Vincent on a Mac. Each step says
what to do and what you should see. Write down anything else, with the step
number, the package file name and, when it helps, **Workspace → Show Log** (the
log hides keys and tokens; still read it before sharing).

The packages are test builds from GitHub Actions: not signed by Apple and
without the update key. That is expected (steps 2 and 10).

Use a small test OpenRouter key with a spending limit (the app's **Connect
OpenRouter** suggests $10 and 90 days). Delete the key in the OpenRouter
dashboard after the tests.

## Getting the package

1. Open the repository's **Actions** tab, workflow **Desktop app**, the latest
   run on the branch `desktop-linux` with a green tick. At the bottom,
   **Artifacts**:

   | Computer | Artifact |
   | --- | --- |
   | Mac with an Apple chip (About This Mac shows "Chip") | `Square-Harness-macOS-Apple-silicon` |
   | Mac with an Intel processor | `Square-Harness-macOS-Intel` |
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
   folder page shows two lines: LaTeX (being prepared) and **Python Lab**,
   which must become "Python Lab is ready" within a few seconds. If it says
   "turned off", copy its reason: that is the most important result of the
   Mac test.
4. **OpenRouter.** **Connect OpenRouter**, sign in in the browser, come back.
   macOS may ask to let the app use the keychain: allow. **Workspace → Show
   Credit and Usage** shows the key's limit.
5. **A question.** Ask something short ("Prove that the square root of 2 is
   irrational"). An answer arrives.
6. **LaTeX.** **Workspace → LaTeX Status** must reach "ready" (about 55 MB is
   downloaded the first time). Then ask for a short write-up as a PDF, or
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
10. **Updates.** **Workspace → Check for Updates…** says this build has no update
    key and offers the Releases page. (Signed updates are tested on Linux with a
    local test feed; a Mac update needs a signed release.)
11. **Uninstall.** **Workspace → Forget OpenRouter Access**, quit, delete the
    app from Applications. Your folder (`~/SH test`) is still there. To remove
    everything else: `~/Library/Application Support/org.squareharness.desktop`.

If an Intel Mac is at hand, steps 2, 3 and 7 on it are the most useful.

## Linux (Louis)

Do steps 3 to 9 and 11 with the `.deb`, then with the AppImage (Linux paths:
the app's data is in `~/.local/share/org.squareharness.desktop`).

12. **.deb.** `sudo apt install ./Square-Harness-1.1.1-rc.1-Linux-x86_64.deb`,
    start it from the applications menu. **Workspace → Check for Updates…**
    says to install the new `.deb` (expected).
13. **AppImage.** `chmod +x` it and run it. If it says FUSE is missing, install
    `libfuse2t64` or run it with `--appimage-extract-and-run`.
14. **Python Lab status on this kernel.** **Workspace → Python Lab Status**
    names the kernel and the Landlock ABI (on a kernel before 6.12 it adds
    "signals checked by the app"). Then repeat step 7 here.
15. **Signed update (AppImage).** With the two test AppImages and the local
    feed prepared on this machine (an old 1.1.0 and a new 1.1.1rc1, both
    signed with a disposable key, served on `127.0.0.1`; see TESTS.md), run the
    old one, start a long request, **Check for Updates…**, **Download and
    Install**, **Restart Now**. The work pauses, the app restarts as 1.1.1rc1
    (the About menu or the update dialog says so) and the work can be resumed.
    Repeat with a feed whose signature was altered: the dialog says the
    signature is not valid and nothing changes.
16. **Uninstall.** `sudo apt remove square-harness` (or delete the AppImage);
    the work folder stays.

## What to report

For each step: done / failed / not done, and for a failure what you saw. The
Python Lab steps (3, 7, 14) and the update (15) are new in this candidate; the
rest repeats the 1.1.0 preview's journey.
