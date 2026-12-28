# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Check and save the desktop app's OpenRouter key.

Run by the launcher with the bundled Python: python3.12 -I -B openrouter.py <app-data-dir>
Reads one JSON object on stdin: {"key", "confirm"}. The key arrives only there (never in argv or
the environment), is sent only to OpenRouter's key-information endpoint, and is never printed.

Unlike DeepInfra, the app cannot create a restricted token from an OpenRouter key: the user
creates a key with its own credit limit and expiry date in the OpenRouter dashboard, and this
helper checks them (GET /api/v1/key) before saving the key into
<app-data-dir>/openrouter/credential (0700 folder, 0600 file), with the setup script's
private-file functions.

Writes one JSON object on stdout:
- {"ok": true, "expires_at": <unix seconds or null>, "limit": <USD or null>, "limit_remaining"}
- {"ok": false, "warnings": [...]} when the key has no credit limit or no expiry and "confirm"
  was not true: the app asks the user, then sends the same request with "confirm": true;
- {"ok": false, "error"} otherwise.
"""
import json
import os
import re
import runpy
import sys
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

ENDPOINT = 'https://openrouter.ai/api/v1/key'
KEY = re.compile(r'^sk-or-[A-Za-z0-9_-]{16,200}$')  # as scripts/setup-openrouter.py
TIMEOUT = 30


def fail(message):
    print(json.dumps({'ok': False, 'error': message}))
    return 1


def key_information(key):
    request = urllib.request.Request(ENDPOINT, headers={'Authorization': f'Bearer {key}', 'Accept': 'application/json'})
    # Like the harness and the setup scripts, ignore proxy settings: the key goes only to OpenRouter.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=TIMEOUT) as response:
        return json.loads(response.read(1 << 20))['data']


def expiry(value):
    if value is None:
        return None
    return int(datetime.fromisoformat(str(value).replace('Z', '+00:00')).timestamp())


def main():
    if len(sys.argv) != 2:
        return fail('Usage: openrouter.py <app-data-dir>')
    setup = runpy.run_path(str(Path(__file__).with_name('setup-deepinfra.py')))
    SetupError = setup['SetupError']
    try:
        request = json.loads(sys.stdin.read(65536))
        key = str(request['key']).strip()
        confirm = request.get('confirm') is True
    except (ValueError, KeyError, TypeError, AttributeError):
        return fail('The request from the app was invalid.')
    if not KEY.match(key):
        return fail('This does not look like an OpenRouter API key: they start with sk-or-. Paste only the key.')
    try:
        data = key_information(key)
        expires_at = expiry(data.get('expires_at'))
        limit, remaining = data.get('limit'), data.get('limit_remaining')
        management = data.get('is_management_key') or data.get('is_provisioning_key')
    except urllib.error.HTTPError as error:
        if error.code == 401:
            return fail('OpenRouter refused this key (HTTP 401): it is wrong, deleted or expired.')
        return fail(f'OpenRouter could not check the key (HTTP {error.code}). Try again in a minute.')
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        return fail(f'Could not reach OpenRouter: {getattr(error, "reason", error)}. Check your network.')
    except (ValueError, KeyError, TypeError, AttributeError):
        return fail('OpenRouter sent an unexpected answer about the key.')
    if management:
        return fail('This is a management key, which can create and delete keys. Create an ordinary API key instead.')
    if expires_at is not None and expires_at <= int(datetime.now().timestamp()):
        return fail('This key has expired. Create a new one in OpenRouter.')
    if isinstance(remaining, (int, float)) and remaining <= 0:
        return fail('This key has no credit left under its limit. Raise the limit or create a new key in OpenRouter.')
    warnings = []
    if limit is None:
        warnings.append('This key has no credit limit: it can spend all the credit on your OpenRouter account.')
    if expires_at is None:
        warnings.append('This key never expires: it stays usable until you delete it in OpenRouter.')
    if warnings and not confirm:
        print(json.dumps({'ok': False, 'warnings': warnings}))
        return 0

    descriptors = []
    try:
        root = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        descriptors.append(root)
        directory = setup['private_directory'](root, 'openrouter')
        descriptors.append(directory)
        descriptors.append(setup['lock_directory'](directory))
        setup['save_credential'](directory, key, setup['existing_credential'](directory))
        key = None
        print(json.dumps({'ok': True, 'expires_at': expires_at, 'limit': limit, 'limit_remaining': remaining}))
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
