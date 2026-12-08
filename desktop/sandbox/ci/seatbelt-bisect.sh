#!/bin/bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors
#
# CI diagnosis on macOS: which Seatbelt operations a trivial program needs. Runs /usr/bin/true
# under profiles that each relax one part of the helper's profile, then shows the denials the
# system logged and the newest crash report.
set -u
helper=$1 scratch=$2
base="$("$helper" profile --scratch "$scratch")"
try() {
  /usr/bin/sandbox-exec -p "$2" /usr/bin/true 2>&1 | head -3
  echo "== $1: ${PIPESTATUS[0]}"
}
try "allow-default" '(version 1)(allow default)'
try "helper" "$base"
try "helper+all-read" "$base(allow file-read*)(allow file-map-executable)"
for extra in '(literal "/")' '(subpath "/usr/bin") (subpath "/bin")' '(subpath "/usr")' \
             '(subpath "/private/preboot")' '(subpath "/usr/libexec")' '(subpath "/private/var/db")' \
             '(subpath "/Library")' '(subpath "/private")' '(subpath "/dev")' '(subpath "/System/Volumes")' \
             '(subpath "/private/var/folders")' '(subpath "/Users/runner")'; do
  try "helper+read $extra" "$base(allow file-read* file-map-executable $extra)"
done
try "helper+metadata-only-root" "$base(allow file-read-metadata (literal \"/\"))"
sleep 2
log show --last 3m --style compact --predicate 'eventMessage CONTAINS[c] "deny("' 2>/dev/null \
  | grep -E "true\(|sqh-sandbox\(|python3?[.0-9]*\(|sandbox-exec\(" | sed -E 's/.*(\(.*\) deny)/\1/' | sort | uniq -c | sort -rn | head -40
latest="$(ls -t ~/Library/Logs/DiagnosticReports/*.ips 2>/dev/null | head -1)"
if [ -n "$latest" ]; then
  echo "== crash report $latest"
  grep -E '"termination"|"indicator"|"reasons"|"namespace"|"details"|"asi"|abort|DYLD|Sandbox' "$latest" | head -30
fi
