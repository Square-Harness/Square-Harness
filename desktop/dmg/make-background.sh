#!/usr/bin/env bash
# Regenerate background.tiff (1x and 2x in one file, for Retina screens). macOS only.
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
swift make-background.swift "$work"
tiffutil -cathidpicheck "$work/background.png" "$work/background@2x.png" -out background.tiff
echo "Wrote $(pwd)/background.tiff"
