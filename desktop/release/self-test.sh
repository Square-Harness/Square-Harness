#!/usr/bin/env bash
# Run the offline self-test of the app inside the finished packages of one folder.
set -euo pipefail
dist="$1"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
if [ "$(uname -s)" = Darwin ]; then
  (
    hdiutil attach -quiet -nobrowse -readonly -mountpoint "$work/dmg" "$dist"/*.dmg
    trap 'hdiutil detach -quiet "$work/dmg" || exit 1' EXIT
    ditto "$work/dmg/Square Harness.app" "$work/Square Harness.app"
  )
  codesign --verify --deep --strict "$work/Square Harness.app"
  "$work/Square Harness.app/Contents/MacOS/square-harness-desktop" --self-test
else
  dpkg-deb -x "$dist"/*.deb "$work/deb"
  "$work/deb/usr/bin/square-harness-desktop" --self-test
  export APPIMAGE_EXTRACT_AND_RUN=1
  for image in "$dist"/*.AppImage; do
    "$image" --self-test
  done
fi
