# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Cloudflare Access entry point for fixed, separately isolated SH workspaces.

Only this optional deployment layer needs PyJWT. SH remains a loopback service
with its ordinary workspace token; the gateway keeps those tokens server-side.
"""
import argparse
from contextlib import ExitStack
from dataclasses import dataclass
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import tempfile
from urllib.parse import parse_qsl, quote, urlsplit

import jwt

if __package__:
    from . import share_store
else:
    try:
        import share_store
    except ModuleNotFoundError as exc:
        if exc.name != 'share_store':
            raise
        share_store = None  # Existing private deployments also install this script by itself.

SHARE_ERRORS = (share_store.ShareError,) if share_store is not None else ()

MAX_BODY = 32 * 1024 * 1024
CHAT_ID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
HOSTNAME = r'[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?'
SHARE_CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
             "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; "
             "manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
STATIC_TYPES = {'.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
                '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
                '.webmanifest': 'application/manifest+json'}
PUBLIC_ASSETS = {'/theme.js', '/icon.svg', '/apple-touch-icon.png', '/manifest.webmanifest',
                 '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png'}
REQUEST_HEADERS = {'accept', 'accept-encoding', 'content-type', 'last-event-id', 'range',
                   'if-none-match', 'if-modified-since'}
HOP_HEADERS = {'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
               'te', 'trailer', 'transfer-encoding', 'upgrade'}
RESPONSE_DROP = HOP_HEADERS | {'set-cookie', 'cache-control', 'expires', 'server', 'date',
                               'access-control-allow-origin', 'access-control-allow-credentials'}


def private_text(path, limit=65536):
    """Read a private regular file, allowing only modes 0600 and 0640."""
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) not in {0o600, 0o640}:
            raise ValueError('Gateway files must be private regular files')
        data = source.read(limit + 1)
    if len(data) > limit:
        raise ValueError('Gateway file is too large')
    return data.decode('utf-8')


@dataclass(frozen=True)
class Tenant:
    port: int
    token_file: Path

    def token(self):
        value = private_text(self.token_file, 4096).strip()
        if not re.fullmatch(r'[A-Za-z0-9_-]{32,256}', value):
            raise ValueError('Invalid private pairing credential')
        return value


@dataclass(frozen=True)
class Settings:
    hostname: str
    issuer: str
    audience: str
    tenants: dict
    feedback_admins: tuple = ()
    share_host: str | None = None
    share_store: Path | None = None
    share_static: Path | None = None

    @classmethod
    def load(cls, path):
        return cls.from_dict(json.loads(private_text(path)))

    @classmethod
    def from_dict(cls, value):
        hostname = value['hostname'].lower()
        issuer, audience = value['issuer'], value['audience']
        if (not re.fullmatch(HOSTNAME, hostname)
                or '..' in hostname or '.' not in hostname):
            raise ValueError('Configure one public DNS hostname without a port')
        if not re.fullmatch(r'https://[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com', issuer):
            raise ValueError('Configure the exact HTTPS Cloudflare Access issuer')
        if not isinstance(audience, str) or not audience or len(audience) > 256 or audience.strip() != audience:
            raise ValueError('Configure the Access application audience')
        tenants, ports = {}, set()
        for email, entry in value['tenants'].items():
            email = email.strip().casefold()
            port, token_file = entry['port'], Path(entry['token_file'])
            if (not re.fullmatch(r'[^\s@]+@[^\s@]+\.[^\s@]+', email) or email in tenants
                    or type(port) is not int or not 1024 <= port <= 65535 or port in ports
                    or not token_file.is_absolute()):
                raise ValueError('Invalid or duplicate tenant mapping')
            tenants[email] = Tenant(port, token_file)
            ports.add(port)
        if not tenants or len(tenants) > 50:
            raise ValueError('Configure between one and fifty tenant identities')
        admins = value.get('feedback_admins', [])
        if (not isinstance(admins, list) or any(not isinstance(email, str) for email in admins)
                or len(admins) > 10):
            raise ValueError('Feedback administrators must be a list of invited emails')
        admins = tuple(email.strip().casefold() for email in admins)
        if len(set(admins)) != len(admins) or any(email not in tenants for email in admins):
            raise ValueError('Feedback administrators must be distinct invited identities')
        sharing = {}
        share_keys = {'share_host', 'share_store', 'share_static'}
        if share_keys.intersection(value):
            if any(not isinstance(value.get(key), str) or not value[key] for key in share_keys):
                raise ValueError('Sharing requires share_host, share_store and share_static together')
            host = value['share_host'].lower()
            root, static = Path(value['share_store']), Path(value['share_static'])
            if (not re.fullmatch(HOSTNAME, host) or '..' in host or '.' not in host
                    or host in {hostname, 'www.' + hostname} or not root.is_absolute()
                    or not static.is_absolute() or not (static / 'index.html').is_file()
                    or root.resolve().is_relative_to(static.resolve())
                    or static.resolve().is_relative_to(root.resolve())):
                raise ValueError('Configure a separate public share hostname, private store and built frontend directory')
            sharing = dict(share_host=host, share_store=root, share_static=static.resolve())
        return cls(hostname, issuer, audience, tenants, admins, **sharing)


class AccessVerifier:
    def __init__(self, settings, key_client=None):
        self.settings = settings
        self.keys = key_client or jwt.PyJWKClient(settings.issuer + '/cdn-cgi/access/certs',
                                                cache_jwk_set=True, lifespan=300, timeout=10)

    def email(self, token):
        if not isinstance(token, str) or not token or len(token) > 32768:
            raise ValueError('Missing identity assertion')
        if jwt.get_unverified_header(token).get('alg') != 'RS256':
            raise ValueError('Unsupported identity signature')
        key = self.keys.get_signing_key_from_jwt(token).key
        claims = jwt.decode(token, key, algorithms=['RS256'], audience=self.settings.audience,
                            issuer=self.settings.issuer, leeway=5,
                            options={'require': ['exp', 'iat', 'aud', 'iss', 'sub', 'email']})
        if not isinstance(claims['email'], str) or not isinstance(claims['sub'], str) or not claims['sub']:
            raise ValueError('Invalid identity claims')
        return claims['email'].strip().casefold()


class Gateway(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, settings, verifier=None):
        if address[0] != '127.0.0.1':
            raise ValueError('The tester gateway must listen on loopback')
        self.settings = settings
        self.verifier = verifier or AccessVerifier(settings)
        if settings.share_host and share_store is None:
            raise ValueError('Install share_store.py beside the gateway to enable sharing')
        self.shares = share_store.ShareStore(settings.share_store, settings.share_host) if settings.share_host else None
        super().__init__(address, Handler)

    def handle_error(self, request, client_address):
        pass  # Never write request headers or credential-bearing exceptions to logs.


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    timeout = 30

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.proxy()

    do_POST = do_PUT = do_DELETE = do_HEAD = do_GET

    def do_OPTIONS(self):
        self.refuse(405)

    def refuse(self, code, message=None):
        body = json.dumps({'error': message or {403: 'Access refused', 503: 'Service unavailable'}.get(code, 'Invalid request')}).encode()
        self.send_response_only(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'private, no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Robots-Tag', 'noindex, nofollow, noarchive')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        if self.command != 'HEAD':
            self.wfile.write(body)

    def identity(self):
        settings = self.server.settings
        hosts = self.headers.get_all('Host', [])
        assertions = self.headers.get_all('Cf-Access-Jwt-Assertion', [])
        if len(hosts) != 1 or hosts[0].lower() not in {settings.hostname, settings.hostname + ':443'}:
            raise ValueError('Unexpected public hostname')
        if self.command not in {'GET', 'HEAD'}:
            origins = self.headers.get_all('Origin', [])
            if len(origins) != 1 or origins[0] != 'https://' + settings.hostname:
                raise ValueError('Cross-origin request')
            if self.headers.get('Sec-Fetch-Site') not in {None, 'same-origin', 'none'}:
                raise ValueError('Cross-site request')
        if len(assertions) != 1:
            raise ValueError('Missing identity assertion')
        email = self.server.verifier.email(assertions[0])
        if email not in settings.tenants:
            raise ValueError('Identity is not invited')
        return email, settings.tenants[email]

    def account(self, email):
        self.json_result({'email': email, 'logout_url': 'https://' + self.server.settings.hostname
                          + '/cdn-cgi/access/logout', 'sharing_enabled': self.server.shares is not None})

    def json_result(self, value):
        data = json.dumps(value).encode()
        self.share_response(200, 'application/json; charset=utf-8', len(data), (data,))

    def share_response(self, code, mime, size, chunks, disposition=None):
        self.send_response_only(code)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(size))
        self.send_header('Cache-Control', 'private, no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Robots-Tag', 'noindex, nofollow, noarchive')
        self.send_header('Content-Security-Policy', SHARE_CSP if not disposition else "sandbox; default-src 'none'")
        if disposition:
            self.send_header('Content-Disposition', disposition)
        self.end_headers()
        if self.command != 'HEAD':
            try:
                for chunk in chunks:
                    self.wfile.write(chunk)
            except OSError:
                self.close_connection = True

    def public_share(self, target):
        if self.command not in {'GET', 'HEAD'}:
            return self.refuse(405)
        if (target.query or self.headers.get_all('Transfer-Encoding')
                or self.headers.get_all('Content-Length', []) not in ([], ['0'])):
            return self.refuse(400)
        match = re.fullmatch(r'/s/(' + share_store.TOKEN + r')(?:/(snapshot\.json|files/'
                             + share_store.FILE_ID + r')?)?', target.path)
        code, path = 200, target.path
        if match and match[2]:
            with self.server.shares.open(match[1], match[2]) as ((name, mime, size), chunks):
                disposition = None
                if name:
                    mode = 'attachment' if mime == 'application/octet-stream' else 'inline'
                    disposition = mode + "; filename*=UTF-8''" + quote(name, safe='')
                return self.share_response(200, mime, size, chunks, disposition)
        if match:
            # Even an expired URL displays the reader's friendly unavailable page.
            try:
                with self.server.shares.open(match[1], 'snapshot.json'):
                    pass
            except share_store.ShareError as exc:
                code = exc.status
            path = '/index.html'
        elif (path not in PUBLIC_ASSETS
              and not re.fullmatch(r'/assets/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2)', path)):
            return self.refuse(404)
        static = self.server.settings.share_static
        asset = (static / path[1:]).resolve()
        if not asset.is_relative_to(static) or not asset.is_file():
            return self.refuse(404)
        with asset.open('rb') as source:
            self.share_response(code, STATIC_TYPES[asset.suffix], os.fstat(source.fileno()).st_size,
                                iter(lambda: source.read(share_store.CHUNK), b''))

    def owner_share(self, email, tenant, chat, body):
        shares = self.server.shares
        if shares is None:
            return self.refuse(404)
        if self.command in {'GET', 'HEAD'}:
            return self.json_result(shares.status(email, chat))
        if self.command not in {'POST', 'DELETE'}:
            return self.refuse(405)
        try:
            options = json.loads(body) if body else {}
        except (ValueError, RecursionError):
            return self.refuse(400)
        if not isinstance(options, dict) or options.keys() - {'previous_url'}:
            return self.refuse(400)
        with shares.mutation(email, chat):
            if 'previous_url' in options and options['previous_url'] != shares.status(email, chat)['url']:
                return self.refuse(409, 'The share link changed. Reopen the sharing dialog.')
            if self.command == 'DELETE':
                shares.revoke(email, chat)
            else:
                with shares.export_slots:
                    self.publish_share(tenant, email, chat)
            result = shares.status(email, chat)
        return self.json_result(result)

    def publish_share(self, tenant, email, chat):
        connection = http.client.HTTPConnection('127.0.0.1', tenant.port, timeout=60)
        try:
            connection.request('GET', '/api/chats/' + chat + '/share-export',
                               headers={'Authorization': 'Bearer ' + tenant.token(), 'X-SH-Share-Export': '1'})
            response = connection.getresponse()
            if response.status != 200:
                status = response.status if response.status in {404, 409, 413} else 502
                messages = {404: 'Conversation not found.', 409: 'The chat changed. Try sharing it again.',
                            413: 'This chat is too large to share.'}
                raise share_store.ShareError(status, messages.get(status, 'The chat snapshot could not be prepared.'))
            length = response.getheader('Content-Length')
            if length is not None and int(length) > share_store.MAX_ARCHIVE:
                raise share_store.ShareError(413, 'This chat is too large to share.')
            with tempfile.TemporaryFile(dir=self.server.shares.root) as source:
                total = 0
                while chunk := response.read(share_store.CHUNK):
                    total += len(chunk)
                    if total > share_store.MAX_ARCHIVE:
                        raise share_store.ShareError(413, 'This chat is too large to share.')
                    source.write(chunk)
                if length is not None and total != int(length):
                    raise share_store.ShareError(502, 'The chat snapshot transfer was incomplete.')
                self.server.shares.publish(email, chat, source)
        finally:
            connection.close()

    def proxy(self):
        connection = None
        locks = ExitStack()
        headers_sent = False
        try:
            target = urlsplit(self.path)
            if (target.scheme or target.netloc or target.fragment or not target.path.startswith('/')
                    or target.path.startswith('//') or target.path.rstrip('/') == '/api/login'
                    or any(key.casefold() == 'token' for key, _ in parse_qsl(target.query, keep_blank_values=True))):
                return self.refuse(403)
            hosts = self.headers.get_all('Host', [])
            hostname = self.server.settings.hostname
            share_host = self.server.settings.share_host
            if share_host and len(hosts) == 1 and hosts[0].lower() in {share_host, share_host + ':443'}:
                return self.public_share(target)
            if (self.command in {'GET', 'HEAD'} and len(hosts) == 1
                    and hosts[0].lower() in {'www.' + hostname, 'www.' + hostname + ':443'}):
                self.send_response_only(308)
                self.send_header('Location', 'https://' + hostname + self.path)
                self.send_header('Cache-Control', 'private, no-store')
                self.send_header('Content-Length', '0')
                self.send_header('Connection', 'close')
                self.end_headers()
                self.close_connection = True
                return
            try:
                email, tenant = self.identity()
            except (ValueError, KeyError, jwt.PyJWTError, OSError):
                return self.refuse(403)
            if target.path.endswith('/share-export'):
                return self.refuse(403)
            owner = re.fullmatch(r'/api/chats/(' + CHAT_ID + r')/share', target.path)
            lengths = self.headers.get_all('Content-Length', [])
            if (self.headers.get_all('Transfer-Encoding') or len(lengths) > 1
                    or (lengths and (not lengths[0].isascii() or not lengths[0].isdigit()))):
                return self.refuse(400)
            length = int(lengths[0]) if lengths else 0
            if owner and length > 2048:
                return self.refuse(413)
            if length > MAX_BODY or (self.command in {'GET', 'HEAD'} and length):
                return self.refuse(413 if length > MAX_BODY else 400)
            body = self.rfile.read(length) if length else None
            if body is not None and len(body) != length:
                return self.refuse(400)
            if target.path == '/api/account':
                return self.account(email) if self.command in {'GET', 'HEAD'} else self.refuse(405)
            if owner:
                return self.refuse(400) if target.query else self.owner_share(email, tenant, owner[1], body)
            deleting = (self.server.shares and self.command == 'DELETE'
                        and re.fullmatch(r'/api/chats/(' + CHAT_ID + r')', target.path))
            if deleting:
                locks.enter_context(self.server.shares.mutation(email, deleting[1]))
            backend_path = self.path
            if target.path.startswith('/api/admin/feedback'):
                if email not in self.server.settings.feedback_admins:
                    return self.refuse(403)
                match = re.fullmatch(r'/api/admin/feedback/([0-9a-f]{16})/'
                                     r'([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/archive', target.path)
                if self.command not in {'GET', 'HEAD'} or target.query or match is None:
                    return self.refuse(403)
                # The URL selects only a configured identity, never a client-supplied port.
                tenant = next((entry for address, entry in self.server.settings.tenants.items()
                               if hashlib.sha256(address.encode()).hexdigest()[:16] == match[1]), None)
                if tenant is None:
                    return self.refuse(404)
                backend_path = '/api/feedback/' + match[2] + '/archive'
            token = tenant.token()
            origin = 'http://127.0.0.1:' + str(tenant.port)
            headers = {name: value for name, value in self.headers.items() if name.lower() in REQUEST_HEADERS}
            headers.update(Host='127.0.0.1:' + str(tenant.port), Authorization='Bearer ' + token,
                           Origin=origin, Connection='close')
            # Never trust a browser-supplied reporter identity.
            headers['X-SH-User-Email'] = email
            if self.command not in {'GET', 'HEAD'}:
                headers['Content-Length'] = str(length)
            connection = http.client.HTTPConnection('127.0.0.1', tenant.port, timeout=45)
            # Hide the snapshot durably before crossing the tenant process boundary.
            # A lost response or restart cannot leave a deleted chat publicly readable.
            suspended = deleting and self.server.shares.mark_deleting(email, deleting[1], True)
            connection.request('GET' if self.command == 'HEAD' else self.command, backend_path, body, headers)
            response = connection.getresponse()
            if deleting and (200 <= response.status < 300 or response.status == 404):
                # An already deleted chat may have lost its previous response.
                # Retrying the deletion also completes the snapshot revocation.
                self.server.shares.revoke(email, deleting[1])
            elif suspended and 400 <= response.status < 500:
                self.server.shares.mark_deleting(email, deleting[1], False)
            self.send_response_only(response.status)
            connection_headers = {part.strip().lower() for part in response.getheader('Connection', '').split(',')}
            for name, value in response.getheaders():
                if name.lower() in RESPONSE_DROP | connection_headers or token in value:
                    continue
                if name.lower() == 'location':
                    redirect = urlsplit(value)
                    if (redirect.scheme or redirect.netloc or not value.startswith('/') or value.startswith('//')
                            or any(k.casefold() == 'token' for k, _ in parse_qsl(redirect.query, keep_blank_values=True))):
                        continue
                self.send_header(name, value)
            self.send_header('Cache-Control', 'private, no-store')
            self.send_header('X-Accel-Buffering', 'no')
            chunked = response.getheader('Content-Length') is None and self.command != 'HEAD'
            if chunked:
                self.send_header('Transfer-Encoding', 'chunked')
            self.end_headers()
            headers_sent = True
            if self.command != 'HEAD':
                while data := response.read1(65536):
                    self.wfile.write((f'{len(data):X}\r\n'.encode() + data + b'\r\n') if chunked else data)
                    self.wfile.flush()
                if chunked:
                    self.wfile.write(b'0\r\n\r\n')
                    self.wfile.flush()
        except SHARE_ERRORS as exc:
            self.refuse(exc.status, str(exc))
        except (OSError, ValueError, sqlite3.Error, http.client.HTTPException):
            if not headers_sent:
                self.refuse(503)
            self.close_connection = True
        finally:
            locks.close()
            if connection is not None:
                connection.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--port', type=int, default=8790)
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        parser.error('The gateway port must be between 1024 and 65535')
    server = Gateway(('127.0.0.1', args.port), Settings.load(args.config))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
