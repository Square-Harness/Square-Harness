#!/usr/bin/env bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Assemble the licence files shipped with the desktop app into src-tauri/resources/legal/.
# Needs cargo-about (cargo install --locked cargo-about --features cli). Run after build-backend.sh.
set -euo pipefail
desktop=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$desktop/.." && pwd)
legal="$desktop/src-tauri/resources/legal"
python="$desktop/src-tauri/resources/python"
mkdir -p "$legal"
cp "$repo/LICENSE.md" "$legal/LICENSE.md"
cp "$repo/NOTICE" "$legal/NOTICE.txt"
(cd "$desktop/src-tauri" && cargo about generate --locked -c ../about.toml ../about.hbs -o "$legal/THIRD-PARTY-RUST.txt")
cat > "$legal/README.txt" <<TEXT
Square Harness desktop app: licences

- LICENSE.md, NOTICE.txt: Square Harness (PolyForm Noncommercial License 1.0.0).
- THIRD-PARTY-RUST.txt: the Rust crates of the launcher (Tauri and its dependencies).
- The bundled Python is python-build-standalone (https://github.com/astral-sh/python-build-standalone),
  CPython under the PSF licence: python/lib/python3.12/LICENSE.txt, which also lists the
  libraries CPython includes.
- Python packages (certifi, pypdf, rich, prompt-toolkit, markdown-it-py, pygments, wcwidth, mdurl):
  each package's licence is in python/lib/python3.12/site-packages/<package>.dist-info/.
- The web interface's third-party notices: python/lib/python3.12/site-packages/mathagent/gui/static/THIRD-PARTY-NOTICES.txt
TEXT
test -f "$python/lib/python3.12/LICENSE.txt" || echo "warning: run build-backend.sh first (no bundled Python licence found)" >&2
echo "Licence files ready: $legal"
