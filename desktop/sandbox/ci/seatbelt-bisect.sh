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
try "broad" '(version 1)(deny default)(allow process*)(allow file-read*)(allow file-map-executable)(allow sysctl-read)(allow mach-lookup)(allow file-read-metadata)(allow ipc-posix-shm-read*)(allow system-info)'
try "broad-no-mach" '(version 1)(deny default)(allow process*)(allow file-read*)(allow file-map-executable)(allow sysctl-read)(allow file-read-metadata)'
try "broad-no-sysctl" '(version 1)(deny default)(allow process*)(allow file-read*)(allow file-map-executable)(allow file-read-metadata)'
try "broad-no-map" '(version 1)(deny default)(allow process*)(allow file-read*)(allow sysctl-read)(allow file-read-metadata)'
try "helper" "$base"
try "helper+all-sysctl" "$base(allow sysctl-read)"
try "helper+all-read" "$base(allow file-read*)(allow file-map-executable)"
try "helper+mach" "$base(allow mach-lookup)"
try "helper+process" "$base(allow process*)"
try "helper+shm" "$base(allow ipc-posix-shm-read*)(allow system-info)"
sleep 2
log show --last 3m --style compact --predicate 'sender == "Sandbox" OR eventMessage CONTAINS[c] "deny("' 2>/dev/null | grep -i "deny" | sed 's/.*deny/deny/' | sort | uniq -c | sort -rn | head -40
latest="$(ls -t ~/Library/Logs/DiagnosticReports/*.ips 2>/dev/null | head -1)"
if [ -n "$latest" ]; then
  echo "== crash report $latest"
  grep -E '"termination"|"indicator"|"reasons"|"namespace"|"details"|"asi"|abort|DYLD|Sandbox' "$latest" | head -30
fi
