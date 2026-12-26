# Releasing Square Harness Desktop

Two things are public: the files of a GitHub release, which never change, and
the feed on the website, which says what version to offer. Installed apps and
the download page follow the feed. Until it moves, nobody is offered a new version.

**You need** write access to this repository and to the website's,
[square-harness.github.io](https://github.com/Square-Harness/square-harness.github.io),
with a checkout of both. On your computer: the GitHub CLI, Rust with `rustup`, and
in the terminal `export SQH_UPDATER_PUBKEY="$(gh variable get SQH_UPDATER_PUBKEY)"`.

## Before the first release

Do this once, in this order.

- [ ] Rules on `main`: pull request, review and passing CI. No force push.
- [ ] A rule on tags `desktop-v*` that blocks changes and deletion. Turn on
      immutable releases.
- [ ] Environment `desktop-signing`: branch `main` only, a second maintainer as
      required reviewer.
- [ ] The update key, created as in [Keys](#keys): the secrets
      `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` of that
      environment, and the repository variable `SQH_UPDATER_PUBKEY`. An app without
      a key never updates, so the first public version must contain it.
- [ ] From an Apple Developer account, the other secrets of that environment. A
      prerelease works without them, a final version is refused:
      `APPLE_CERTIFICATE` (base64 of the Developer ID Application `.p12`),
      `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, and a notary key as
      `APPLE_API_ISSUER`, `APPLE_API_KEY` (its ID) and `APPLE_API_KEY_P8` (its content).
- [ ] Rules on the website's `main`: it decides what everybody is offered.
- [ ] One complete prerelease, from step 1 to an update of an installed copy.
- [ ] Before the first **stable** version, merge `download.html` on the website.
      Keep one pair of `<!-- downloads -->` and `<!-- /downloads -->` markers
      and one separate pair of `<!-- commands -->` and `<!-- /commands -->`.
      The release workflow checks the template before building a stable version.

## Each release

| | Step | Who | Done when |
| --- | --- | --- | --- |
| 1 | Merge a pull request to `main` with the new `mathagent.__version__`, the changelog and `desktop/release/notes/<version>.md`. `<version>` is what `cargo xtask version` prints in `desktop/`. The update window shows those notes, so keep them short and without formatting. | Author, reviewer | CI passes on the merge commit |
| 2 | **Actions → Desktop release → Run workflow** on `main`. Enter `<version>`. | Maintainer | The `check` job passes |
| 3 | Approve the `desktop-signing` environment twice: for `package`, after `compile` passes, and for `sign`. | Second maintainer | The draft `desktop-v<version>` holds the packages, signatures, checksums and `feed.json` |
| 4 | Download the packages from the draft and run steps 1 to 4 of [the release check](HUMAN-TESTS.md#release-check) on a clean Mac and a clean Linux computer. Only people with write access see a draft: send the files to other testers. | Mac tester, Linux tester | Both write "passed" with the checksum in the pull request of step 1 |
| 5 | For a stable version, refresh the website checkout from its default branch and run `cargo xtask check-site <folder of the website>` from `desktop/`. Only after it passes, publish the draft. Leave **Set as the latest release** unchecked. | Maintainer | The release page is public |
| 6 | From `desktop/`, move the feed in a checkout of the website: `cargo xtask promote https://github.com/Square-Harness/Square-Harness/releases/download/desktop-v<version>/feed.json <folder of the website>` | Maintainer | The command has checked every public file, and the change to the website shows the checksums that the testers wrote in step 4. Review and merge it |
| 7 | Check what the public gets: `cargo xtask verify https://squareharness.org/desktop/stable.json`. Open the download page. In an installed earlier version, run step 5 of the release check. | Maintainer | The earlier version updates and its work is intact |

If a step fails, stop. The previous version stays on offer. Use **Re-run failed
jobs** to finish an interrupted upload: it keeps the packages that were built and
refuses to replace a file. To build again before publication, delete the draft and
start at step 2. After publication, a change needs a new version.

A stable engine can also ship inside a desktop prerelease with the same numeric
version. For example, with engine `1.6.0`, check `cargo xtask version --tag desktop-v1.6.0-beta.1`
in step 1 and use `1.6.0-beta.1` for the notes and workflow input. The app and
updater use that full version. The bundled engine keeps its original version.

A prerelease follows the same steps. With `mathagent.__version__ = '1.6.0rc1'`,
`<version>` is `1.6.0-rc.1` everywhere above, in the name of the notes too. Step 6
then writes `desktop/preview.json` alone, so check that address in step 7. Only
installed prereleases read it, and they move on to the final version. The download
page does not change. The release page shows the commands to install it.

Before the first stable desktop release you can offer a public beta. Check the
website template as for a stable version. Add `--public-beta` after the website
folder in step 6 to update the download page and preview feed together. Verify
the preview URL, beta label, Mac command and both Linux packages. This never
writes the stable feed and refuses to replace an existing stable release.

Without Apple's certificate, the workflow warns and makes a prerelease that macOS
blocks after a browser download. Testers on a Mac use the commands of the release
page. In step 4 those addresses are not public yet: get the files with
`gh release download desktop-v<version>`, then run the commands after `curl`. After an
update, macOS can ask again for access to folders. The update key does not depend
on Apple, so such a copy can move on to a signed version.

The Mac terminal commands need write access to Applications and room for both
copies. Quit the app first. The commands copy to a temporary folder in Applications,
detach the disk image, verify the copy and replace the installed app in one step.
If the copy or verification fails, the previous app stays in place. If the disk
image is busy, eject it in Finder before trying again.

## A bad release

1. **Stop offering it.** Revert the website change of step 6. New downloads and
   update checks return to the previous version within minutes, for installed
   prereleases too. If a prerelease was offered since, Git reports a conflict in
   `desktop/preview.json`: keep that file, and restore `desktop/stable.json` and
   `download.html` alone. A copy that has already downloaded the bad version installs
   it when its user quits.
2. **Warn.** Add the problem to the top of the GitHub release. Keep its files and tag.
3. **Repair.** Release a higher version. Installed copies accept no lower one, so
   the bad version stays on the computers that have it until then.
4. **Someone cannot wait.** They quit the app and install the previous package
   over it. Settings written by the newer version are kept. Conversations that a
   newer version saved in a new format cannot be opened by an older one, so
   restore the backup of the work folder or wait for the repair.

## Keys

The update key decides what installed apps accept. Apple's certificate decides what
a Mac opens. They are independent.

- **Set up once.** On a trusted computer, install the command with
  `cargo install --locked tauri-cli@2.12.6`, then create the key with
  `cargo tauri signer generate -w <file>` and a password. Store both in the
  `desktop-signing` environment, and offline in two places. Put the public key in
  the repository variable `SQH_UPDATER_PUBKEY`.
- **Change the key.** Set the variable `SQH_UPDATER_NEXT_PUBKEY` to the new public
  key, from the `.pub` file written with it, and release a final version. It is
  still signed with the old key and tells apps about the new one. Before the
  release after it, replace the secret `TAURI_SIGNING_PRIVATE_KEY` and its
  password, set `SQH_UPDATER_PUBKEY` to the new key and delete
  `SQH_UPDATER_NEXT_PUBKEY`. An app that missed the version in between is sent to
  the release page on GitHub.
- **The key is lost.** Release with a new key. Installed apps refuse the update,
  change nothing and offer the release page. Announce a manual installation.
- **The key is stolen.** Delete `desktop/stable.json` and `desktop/preview.json`
  from the website: apps then find no update and keep working. Delete the secret,
  check the website and the releases for changes, then proceed as for a lost key and say why. The key
  alone reaches nobody: an attacker also needs the website.
- **Apple's certificate expires.** Notarized packages keep working. Renew it
  before the next release.
- **The domain.** Installed apps know `squareharness.org`. If it lapses, updates
  stop. Whoever takes it could show new visitors a false download, but not change an
  installed copy without the update key.

## Drill

Do this with a prerelease before the first public version, then once a year.

1. Cancel the workflow during the upload, then re-run the failed jobs. The draft
   ends complete, with the same checksums.
2. Install the prerelease, publish the next one and update with a request running.
3. Roll the feed back. The updated copy says that it has the latest version. A new
   visitor gets the previous one.
4. Read the update key from its offline copy and sign a scratch file with it.
