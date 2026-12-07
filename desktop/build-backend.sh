#!/usr/bin/env bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Build the portable Python that the desktop app bundles: python-build-standalone with
# Square Harness installed into it. Run on a machine of the same OS and architecture as
# the target (the bundled interpreter runs pip and compileall).
#
#   desktop/build-backend.sh aarch64-apple-darwin | x86_64-apple-darwin | x86_64-unknown-linux-gnu
#
# Output: desktop/src-tauri/resources/python/ and desktop/src-tauri/resources/helper/.
set -euo pipefail

PBS_RELEASE=20261124
PY_VERSION=3.12.16
CERTIFI_VERSION=2026.11.20

target=${1:?usage: build-backend.sh <target-triple>}
case "$target" in
  aarch64-apple-darwin)     sha=9d6d9d0d85feda3f9cb4eb3e048f0fed21ed280feda087927eaa4fbc7124826f; os=Darwin; arch=arm64 ;;
  x86_64-apple-darwin)      sha=6d7ef4efa1adf65f312e6e865040ce03ef8a4bd7e1b45415193295c9ffc0dbdd; os=Darwin; arch=x86_64 ;;
  x86_64-unknown-linux-gnu) sha=7e1adaea26c959d13aa1120be1ae62a1ea1bb52adcb382679fffe9217e22adff; os=Linux; arch=x86_64 ;;
  *) echo "Unsupported target: $target" >&2; exit 2 ;;
esac
if [[ "$(uname -s)" != "$os" || "$(uname -m)" != "$arch" ]]; then
  echo "Build $target on $os/$arch; this machine is $(uname -s)/$(uname -m)." >&2
  exit 2
fi

desktop=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$desktop/.." && pwd)
cache="$desktop/.cache"
resources="$desktop/src-tauri/resources"
out="$resources/python"
archive="cpython-$PY_VERSION+$PBS_RELEASE-$target-install_only_stripped.tar.gz"
url="https://github.com/astral-sh/python-build-standalone/releases/download/$PBS_RELEASE/$archive"

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

mkdir -p "$cache"
if [[ ! -f "$cache/$archive" ]] || [[ "$(sha256 "$cache/$archive")" != "$sha" ]]; then
  echo "Downloading $archive"
  curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "$cache/$archive.part" "$url"
  mv "$cache/$archive.part" "$cache/$archive"
fi
actual=$(sha256 "$cache/$archive")
if [[ "$actual" != "$sha" ]]; then
  echo "Checksum mismatch for $archive: expected $sha, got $actual" >&2
  exit 1
fi

staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
tar -xzf "$cache/$archive" -C "$staging"
py="$staging/python/bin/python3.12"

echo "Installing Square Harness into the portable Python"
"$py" -I -m pip install --quiet --no-compile --no-cache-dir --disable-pip-version-check \
  "$repo[research,office]" "certifi==$CERTIFI_VERSION"

lib="$staging/python/lib/python3.12"
# Not needed at run time: test suites, Tcl/Tk, IDLE, C headers and build configuration, and
# pip itself (nothing is installed later).
rm -rf "$lib/test" "$lib/idlelib" "$lib/tkinter" "$lib/turtledemo" "$lib/ensurepip" \
       "$lib"/lib-dynload/_tkinter* "$staging"/python/lib/{libtcl,libtk,tcl,tk,itcl,thread}* \
       "$staging/python/include" "$staging/python/lib/pkgconfig" "$lib"/config-3.12-* \
       "$lib"/site-packages/pip "$lib"/site-packages/pip-*.dist-info
# The interpreter is statically linked and no extension module links libpython (checked
# with otool -L / ldd); the shared library only serves embedding, which the app never does.
rm -f "$staging"/python/lib/libpython3*
# Keep only the interpreter in bin/: console scripts carry this build machine's interpreter
# path in their shebang, the *-config scripts are for building extensions, and the python and
# python3 symlinks would be copied as full duplicates when Tauri bundles resources. The app
# runs bin/python3.12 directly.
find "$staging/python/bin" -mindepth 1 \! -name python3.12 -exec rm -f {} +
rm -rf "$staging/python/share"
find "$staging/python" -name __pycache__ -type d -prune -exec rm -rf {} +

# Precompile once at build time; the app runs Python with -B, so nothing is written later.
"$py" -I -m compileall -q -j 0 "$lib" >/dev/null

if [[ "$os" == Darwin ]]; then
  # An ad-hoc signature on every nested Mach-O file, so the bundle verifies with --deep --strict.
  while IFS= read -r -d '' file; do
    if file -b "$file" | grep -q 'Mach-O'; then
      codesign --force --sign - --timestamp=none "$file" 2>&1 | { grep -v "replacing existing signature" || true; } >&2
    fi
  done < <(find "$staging/python" -type f \( -perm -u+x -o -name '*.so' -o -name '*.dylib' \) -print0)
fi

"$py" -I -B -c 'import certifi, defusedxml, docx, mathagent, openpyxl, pypdf, ssl, sys, xlsxwriter; print("Bundled", sys.version.split()[0], "mathagent", mathagent.__version__, "|", ssl.OPENSSL_VERSION)'
"$py" -I -B -m mathagent --help >/dev/null

rm -rf "$out"
mkdir -p "$resources"
mv "$staging/python" "$out"
mkdir -p "$resources/helper"
cp "$repo/scripts/setup-deepinfra.py" "$resources/helper/setup-deepinfra.py"
cp "$desktop"/helper/*.py "$resources/helper/" 2>/dev/null || true

echo "Portable Python ready: $out ($(du -sh "$out" | cut -f1))"
