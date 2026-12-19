#!/bin/bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors
#
# CI diagnosis on macOS, run when the probe fails: under the helper's profile (with every read
# allowed, so that Python starts), can a program read another process's arguments and
# environment (KERN_PROCARGS2), and does kill(-1) reach a process outside the sandbox? Each
# variant adds one rule, to find the one that closes the hole. The watcher outside records a
# harmless SIGCONT.
set -u
helper=$1 scratch=$2 python=$3
base="$("$helper" profile --scratch "$scratch")(allow file-read*)(allow file-map-executable)(allow process-exec)"
mark="$RUNNER_TEMP/sigcont"
SQH_DIAG_ENV=visible M="$mark" bash -c 'trap "touch \"\$M\"" CONT; while :; do sleep 0.2; done' &
watcher=$!
sleep 1
code='
import ctypes, os, signal, sys
libc = ctypes.CDLL(None, use_errno=True)
mib = (ctypes.c_int * 3)(1, 49, int(sys.argv[1]))
buf = ctypes.create_string_buffer(1 << 16); size = ctypes.c_size_t(1 << 16)
if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, ctypes.c_size_t(0)) == 0:
    print("procargs OPEN, environment", "visible" if b"SQH_DIAG_ENV" in buf.raw[:size.value] else "hidden")
else:
    print("procargs refused errno", ctypes.get_errno())
try:
    os.kill(-1, signal.SIGCONT); print("kill(-1) returned ok")
except OSError as e:
    print("kill(-1) refused", e.errno)
'
try() {
  rm -f "$mark"
  /usr/bin/sandbox-exec -p "$2" "$python" -I -c "$code" "$watcher" 2>&1 | tail -3
  sleep 0.6
  if [ -e "$mark" ]; then echo "   watcher OUTSIDE got the signal"; else echo "   watcher outside untouched"; fi
  echo "== $1"
}
try "helper" "$base"
try "+deny sysctl-read kern.procargs2" "$base(deny sysctl-read (sysctl-name \"kern.procargs2\"))"
try "+deny sysctl-read kern.procargs prefix" "$base(deny sysctl-read (sysctl-name-prefix \"kern.procargs\"))"
try "+deny process-info* others" "$base(deny process-info* (target others))"
try "+deny process-info*" "$base(deny process-info*)"
try "+deny process-info-pidinfo" "$base(deny process-info-pidinfo)"
try "+deny signal others" "$base(deny signal (target others))"
try "+deny signal" "$base(deny signal)"
kill "$watcher"
sleep 2
log show --last 2m --style compact --predicate 'eventMessage CONTAINS[c] "deny("' 2>/dev/null \
  | grep -E "python3?[.0-9]*\(" | sed -E 's/.*(\(.*\) deny)/\1/' | sort | uniq -c | sort -rn | head -30
