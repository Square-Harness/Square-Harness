# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The desktop launch contract, and the provider account calls of the desktop launcher.

The Rust desktop launcher reads `desktop_launch.json` from the bundled Python package. It defines
the loopback address, readiness line, provider arguments, private key file variables, environment
cleanup and desktop settings. The server launcher configures its profiles independently.

`python -m mathagent.desktop_launch` answers the launcher. It reads one JSON request on stdin and
prints one JSON reply on stdout, so a key or authorization code never appears in argv, the
environment or a log:

- ``{"action": "exchange", "code": ..., "code_verifier": ...}`` exchanges a one-use OAuth PKCE
  code for a key, then reads the key's limit and usage;
- ``{"action": "key-info", "key": ...}`` reads the limit, usage and expiry OpenRouter reports for
  a key (and the account balance when the key may read it);
- ``{"action": "mistral-info", "key": ...}`` lists the account’s eligible Mistral models;
- ``{"action": "contract"}`` validates and prints the installed contract.

HTTPS uses the interpreter's default certificate store, which honours the ``SSL_CERT_FILE`` the
launcher sets from its CA setting.
"""
import json
from importlib.resources import files
import re
import ssl
import sys
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

from .agent import AgentError, _NoModelRedirects

SCHEMA_VERSION = 1
OPENROUTER = 'https://openrouter.ai/api/v1'
KEY = re.compile(r'^sk-or-[A-Za-z0-9_-]{16,200}$')
_CODE = re.compile(r'^[A-Za-z0-9._~-]{1,512}$')
_VERIFIER = re.compile(r'^[A-Za-z0-9._~-]{43,128}$')  # RFC 7636 section 4.1
TIMEOUT = 30
_FIELDS = {'schema_version': int, 'bind_host': str, 'ready_prefix': str, 'harness_arguments': list,
           'key_file_env': str, 'mistral_arguments': list, 'mistral_key_file_env': str,
           'compatible_arguments': list, 'compatible_key_file_env': str,
           'credential_environment': list, 'hosted_environment': list,
           'desktop_environment': dict}


class LaunchError(Exception):
    """A request the launcher shows to the user as it is."""

    def __init__(self, kind, message):
        super().__init__(message)
        self.kind = kind


def load(path=None):
    """The validated launch contract (the installed copy unless a path is given)."""
    source = files('mathagent').joinpath('desktop_launch.json') if path is None else path
    contract = json.loads(source.read_text(encoding='utf-8'))
    if not isinstance(contract, dict) or set(contract) != set(_FIELDS):
        raise ValueError('desktop_launch.json must contain exactly: ' + ', '.join(sorted(_FIELDS)))
    for name, kind in _FIELDS.items():
        if not isinstance(contract[name], kind) or (kind is int and isinstance(contract[name], bool)):
            raise ValueError(f'desktop_launch.json: {name} must be a {kind.__name__}')
    if contract['schema_version'] != SCHEMA_VERSION:
        raise ValueError(f'desktop_launch.json: schema version {contract["schema_version"]} is not {SCHEMA_VERSION}')
    for name in ('harness_arguments', 'mistral_arguments', 'compatible_arguments',
                 'credential_environment', 'hosted_environment'):
        if not all(isinstance(item, str) and item for item in contract[name]):
            raise ValueError(f'desktop_launch.json: {name} must list nonempty strings')
    if not all(isinstance(k, str) and isinstance(v, str) for k, v in contract['desktop_environment'].items()):
        raise ValueError('desktop_launch.json: desktop_environment maps names to strings')
    for name in ('key_file_env', 'mistral_key_file_env', 'compatible_key_file_env'):
        if contract[name] not in contract['credential_environment']:
            raise ValueError(f'desktop_launch.json: {name} must be among the removed credential variables')
    return contract


def _call(method, path, *, key=None, body=None):
    headers = {'Accept': 'application/json', 'User-Agent': 'square-harness-desktop'}
    if key is not None:
        headers['Authorization'] = 'Bearer ' + key
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers['Content-Type'] = 'application/json'
    request = Request(OPENROUTER + path, data=data, headers=headers, method=method)
    try:
        # Neither the bearer token nor the authorization code may follow a redirect.
        opener = build_opener(ProxyHandler({}), _NoModelRedirects())
        with opener.open(request, timeout=TIMEOUT) as response:
            reply = json.loads(response.read(1_048_576))
    except HTTPError as error:
        # Provider error bodies can echo a key or the one-use code.
        error.close()
        raise _Refused(error.code, f'HTTP {error.code}') from None
    except ssl.SSLError as error:
        raise LaunchError('network', 'The secure connection to OpenRouter failed (' + str(error.reason or error) +
                          '). On a network that inspects secure connections, start Square with '
                          'SSL_CERT_FILE set to its CA certificate.') from None
    except (URLError, OSError) as error:
        raise LaunchError('network', 'Cannot reach OpenRouter. Check the network and try again.') from None
    except ValueError:
        raise LaunchError('provider', 'OpenRouter sent a reply that is not JSON.') from None
    if not isinstance(reply, dict):
        raise LaunchError('provider', 'OpenRouter sent an unexpected reply.')
    return reply


class _Refused(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def key_info(key):
    """What OpenRouter reports for this key: label, limit, usage, expiry, and the balance if readable."""
    if not isinstance(key, str) or not KEY.match(key):
        raise LaunchError('invalid_key', 'This does not look like an OpenRouter key (they start with sk-or-).')
    try:
        data = _call('GET', '/key', key=key).get('data')
    except _Refused as refused:
        if refused.status in (401, 403):
            raise LaunchError('invalid_key', 'OpenRouter does not accept this key: ' + refused.message) from None
        raise LaunchError('provider', 'OpenRouter could not describe this key: ' + refused.message) from None
    if not isinstance(data, dict):
        raise LaunchError('provider', 'OpenRouter sent an unexpected description of the key.')
    def safe_text(name):
        value = data.get(name)
        return value if isinstance(value, str) and key not in value else None

    info = {'label': safe_text('label'),
            'limit': _number(data.get('limit')), 'limit_remaining': _number(data.get('limit_remaining')),
            'limit_reset': safe_text('limit_reset'),
            'usage': _number(data.get('usage')),
            'expires_at': safe_text('expires_at'),
            'is_free_tier': data.get('is_free_tier') is True, 'credits_remaining': None}
    try:
        credits = _call('GET', '/credits', key=key).get('data')
        total, used = _number(credits.get('total_credits')), _number(credits.get('total_usage'))
        if total is not None and used is not None:
            info['credits_remaining'] = round(total - used, 6)
    except (_Refused, LaunchError, AttributeError):
        pass  # Some keys may not read the account balance; the key's own figures still apply.
    warnings = []
    if info['credits_remaining'] is not None and info['credits_remaining'] <= 0:
        warnings.append('The OpenRouter account has no credit left. Add credit at openrouter.ai/settings/credits '
                        'before asking the model.')
    if info['limit_remaining'] is not None and info['limit_remaining'] <= 0:
        warnings.append('This key has reached its credit limit. Raise the limit in OpenRouter or connect again.')
    info['warnings'] = warnings
    return info


def exchange(code, verifier):
    """Exchange a one-use PKCE authorization code for a key, then describe the key."""
    if not isinstance(code, str) or not _CODE.match(code):
        raise LaunchError('refused', 'The sign-in returned an unusable authorization code. Connect again.')
    if not isinstance(verifier, str) or not _VERIFIER.match(verifier):
        raise LaunchError('refused', 'The sign-in request is incomplete. Connect again.')
    try:
        reply = _call('POST', '/auth/keys', body={'code': code, 'code_verifier': verifier,
                                                 'code_challenge_method': 'S256'})
    except _Refused as refused:
        if refused.status in (400, 401, 403):
            raise LaunchError('refused', 'OpenRouter refused the sign-in code (' + refused.message +
                              '). It may have expired or been used already. Connect again.') from None
        raise LaunchError('provider', 'OpenRouter could not create the key: ' + refused.message) from None
    key = reply.get('key')
    if not isinstance(key, str) or not KEY.match(key):
        raise LaunchError('provider', 'OpenRouter did not return a usable key.')
    try:
        info = key_info(key)
    except LaunchError as error:
        info = {'warnings': ['The key was created, but its limits could not be read: ' + str(error)]}
    return {'key': key, 'info': info}


def answer(request):
    """The reply to one launcher request."""
    if not isinstance(request, dict):
        raise LaunchError('request', 'The request must be a JSON object.')
    action = request.get('action')
    if action == 'exchange':
        return exchange(request.get('code'), request.get('code_verifier'))
    if action == 'key-info':
        return {'info': key_info(request.get('key'))}
    if action == 'mistral-info':
        from .mistral import validate_key
        try:
            models = validate_key(request.get('key'))
        except AgentError as error:
            raise LaunchError('provider', str(error)) from None
        return {'info': {'models': models}}
    if action == 'contract':
        return {'contract': load()}
    raise LaunchError('request', 'Unknown request.')


def main():
    try:
        request = json.loads(sys.stdin.read(65_536) or 'null')
        reply = {'ok': True, **answer(request)}
    except LaunchError as error:
        reply = {'ok': False, 'kind': error.kind, 'error': str(error)}
    except (ValueError, OSError) as error:
        reply = {'ok': False, 'kind': 'request', 'error': str(error)}
    sys.stdout.write(json.dumps(reply) + '\n')
    sys.stdout.flush()
    return 0 if reply['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
