# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Mint the desktop app's scoped DeepInfra token, reusing scripts/setup-deepinfra.py.

Run by the launcher with the bundled Python: python3.12 -I -B mint.py <app-data-dir>
Reads one JSON object on stdin: {"key", "key_name", "limit", "days"}. The account key arrives
only there (never in argv or the environment), is sent only to DeepInfra by the setup script's
request_credential, and is never written or printed. Writes one JSON object on stdout:
{"ok": true, "model", "expires_at", "limit"} or {"ok": false, "error"}. The token itself is
saved by save_credential into <app-data-dir>/deepinfra/credential (0700 folder, 0600 file) and
is never printed.

The functions used here are the setup script's tested ones; the script's $1 / 24 h limits live
only in its argparse validators, which this helper replaces with the desktop limits below.
"""
import base64
import json
import math
import os
import runpy
import sys
import time
from pathlib import Path

MIN_LIMIT, MAX_LIMIT = 1.0, 500.0  # USD per token (DeepInfra itself accepted up to $10,000)
MIN_DAYS, MAX_DAYS = 30, 365       # DeepInfra rejected 730 days; 366 was the largest accepted


def fail(message):
    print(json.dumps({'ok': False, 'error': message}))
    return 1


def token_expiry(token):
    """The `exp` claim of `jwt:<header>.<payload>.<signature>` (decoded, not verified)."""
    try:
        payload = token.split(':', 1)[1].split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
        expiry = claims.get('exp')
        return int(expiry) if isinstance(expiry, (int, float)) and expiry > 0 else None
    except (IndexError, ValueError, TypeError, UnicodeError):
        return None


def main():
    if len(sys.argv) != 2:
        return fail('Usage: mint.py <app-data-dir>')
    setup = runpy.run_path(str(Path(__file__).with_name('setup-deepinfra.py')))
    SetupError = setup['SetupError']
    try:
        request = json.loads(sys.stdin.read(65536))
        key = str(request['key']).strip()
        key_name = str(request['key_name']).strip()
        limit = float(request['limit'])
        days = int(request['days'])
    except (ValueError, KeyError, TypeError):
        return fail('The request from the app was invalid.')
    if not key or any(char.isspace() for char in key):
        return fail('Enter only the API key, without spaces or a "Bearer" prefix.')
    if key.startswith('jwt:'):
        return fail('This is a scoped token, not an account key. Paste the key shown in DeepInfra Dashboard → Keys.')
    if not key_name or any(ord(char) < 32 for char in key_name):
        return fail('Enter the name of the key exactly as it appears in DeepInfra Dashboard → Keys.')
    if not math.isfinite(limit) or not MIN_LIMIT <= limit <= MAX_LIMIT:
        return fail(f'Choose a spending limit from ${MIN_LIMIT:.0f} to ${MAX_LIMIT:.0f}.')
    if not MIN_DAYS <= days <= MAX_DAYS:
        return fail(f'Choose a duration from {MIN_DAYS} to {MAX_DAYS} days.')
    hours = days * 24

    descriptors = []
    try:
        root = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        descriptors.append(root)
        directory = setup['private_directory'](root, 'deepinfra')
        descriptors.append(directory)
        descriptors.append(setup['lock_directory'](directory))
        previous = setup['existing_credential'](directory)
        requested_at = int(time.time())
        try:
            token = setup['request_credential'](key, key_name, limit, hours)
        except SetupError as error:
            message = str(error)
            if 'HTTP 422' in message:
                # The duration and limit were checked above, so the key name is the likely cause.
                message = ('DeepInfra rejected the settings (HTTP 422). Check that the key name matches '
                           'the name in DeepInfra Dashboard → Keys exactly.')
            return fail(message)
        finally:
            key = None
        setup['save_credential'](directory, token, previous)
        expires_at = token_expiry(token) or requested_at + hours * 3600
        token = None
        print(json.dumps({'ok': True, 'model': setup['MODEL'], 'expires_at': expires_at, 'limit': limit}))
        return 0
    except SetupError as error:
        return fail(str(error))
    except OSError:
        return fail('Could not safely access the private credential files.')
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


if __name__ == '__main__':
    sys.exit(main())
