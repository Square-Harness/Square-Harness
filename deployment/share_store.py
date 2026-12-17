# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Gateway-owned, read-only publications. No tenant workspace is mounted here."""
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import json
import os
import re
import secrets
import sqlite3
import stat
import threading
from zipfile import BadZipFile, ZIP_STORED, ZipFile

MAX_ARCHIVE = 128 * 1024 * 1024
MAX_SNAPSHOT = 32 * 1024 * 1024
MAX_FILE = 100_000_000  # Includes the largest Write-Up source ZIP.
MAX_FILES = 2048
CHUNK = 128 * 1024
FILE_ID = r'[0-9a-f]{32}'
TOKEN = r'[A-Za-z0-9_-]{43}'


class ShareError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def entries(archive):
    """Accept only the stored, flat entries described by the tenant's export."""
    invalid = ShareError(502, 'The chat snapshot is invalid.')
    members = archive.infolist()
    if len(members) > MAX_FILES + 1 or sum(m.file_size for m in members) > MAX_ARCHIVE:
        raise ShareError(413, 'This chat is too large to share.')
    sizes = {m.filename: m.file_size for m in members}
    if (len(sizes) != len(members) or 'snapshot.json' not in sizes
            or any(m.compress_type != ZIP_STORED or m.flag_bits & 1 for m in members)):
        raise invalid
    if sizes['snapshot.json'] > MAX_SNAPSHOT or any(size > MAX_FILE for size in sizes.values()):
        raise ShareError(413, 'This chat is too large to share.')
    manifest = json.loads(archive.read('snapshot.json'))
    if not isinstance(manifest, dict) or not isinstance(manifest.get('files'), list):
        raise invalid
    result = {'snapshot.json': ('', 'application/json', sizes['snapshot.json'])}
    for f in manifest['files']:
        if not isinstance(f, dict) or not isinstance(f.get('id'), str) or not re.fullmatch(FILE_ID, f['id']):
            raise invalid
        key, name, mime, size = 'files/' + f['id'], f.get('name'), f.get('mime'), f.get('size')
        if (key in result or key not in sizes or type(size) is not int or sizes[key] != size
                or not isinstance(name, str) or not 1 <= len(name) <= 255 or name in {'.', '..'}
                or re.search(r'[/\\\x00-\x1f\x7f]', name) or not isinstance(mime, str)):
            raise invalid
        # Inline formats additionally require a matching signature when their bytes are imported.
        inline_types = {'image/png', 'image/jpeg', 'image/webp', 'application/pdf'}
        result[key] = (name, mime if mime in inline_types else 'application/octet-stream', size)
    if sizes.keys() != result.keys():
        raise invalid
    return result


class ShareStore:
    def __init__(self, root, host):
        root.mkdir(mode=0o700, exist_ok=True)
        info = root.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) != 0o700):
            raise ValueError('The share store must be a private gateway-owned directory (0700)')
        self.root, self.host = root, host
        self.path = root / 'shares.sqlite3'
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600:
                raise ValueError('The share database must be a private gateway-owned regular file (0600)')
        finally:
            os.close(fd)
        self.locks = [threading.Lock() for _ in range(64)]
        self.export_slots = threading.BoundedSemaphore(2)
        with self.connection() as db:
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript("""
                CREATE TABLE IF NOT EXISTS shares (
                    id INTEGER PRIMARY KEY, owner TEXT NOT NULL, chat TEXT NOT NULL,
                    token TEXT NOT NULL UNIQUE, updated TEXT NOT NULL,
                    deleting INTEGER NOT NULL DEFAULT 0, UNIQUE(owner, chat)
                );
                CREATE TABLE IF NOT EXISTS files (
                    id INTEGER PRIMARY KEY, share INTEGER NOT NULL REFERENCES shares ON DELETE CASCADE,
                    key TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
                    UNIQUE(share, key)
                );
                CREATE TABLE IF NOT EXISTS chunks (
                    file INTEGER NOT NULL REFERENCES files ON DELETE CASCADE, seq INTEGER NOT NULL,
                    data BLOB NOT NULL, PRIMARY KEY(file, seq)
                ) WITHOUT ROWID;
            """)

    @contextmanager
    def connection(self):
        with closing(sqlite3.connect(self.path.as_uri() + '?mode=rw', uri=True, timeout=30)) as db:
            db.execute('PRAGMA foreign_keys=ON')
            with db:
                yield db

    def mutation(self, owner, chat):
        # Keep same-chat publication, revocation and private chat deletion in request order.
        return self.locks[hash((owner, chat)) % len(self.locks)]

    def status(self, owner, chat):
        with self.connection() as db:
            row = db.execute('SELECT token, updated FROM shares WHERE owner=? AND chat=? AND deleting=0',
                             (owner, chat)).fetchone()
        return {'url': 'https://' + self.host + '/s/' + row[0] if row else None, 'shared_at': row[1] if row else None}

    def mark_deleting(self, owner, chat, deleting):
        with self.connection() as db:
            return db.execute('UPDATE shares SET deleting=? WHERE owner=? AND chat=? AND deleting<>?',
                              (deleting, owner, chat, deleting)).rowcount == 1

    def revoke(self, owner, chat):
        with self.connection() as db:
            db.execute('DELETE FROM shares WHERE owner=? AND chat=?', (owner, chat))

    def publish(self, owner, chat, source):
        try:
            with ZipFile(source) as archive:
                files = entries(archive)
                with self.connection() as db:
                    updated = datetime.now(timezone.utc).isoformat()
                    db.execute('INSERT INTO shares(owner,chat,token,updated) VALUES(?,?,?,?) '
                               'ON CONFLICT(owner,chat) DO UPDATE SET updated=excluded.updated, deleting=0, '
                               'token=CASE WHEN deleting THEN excluded.token ELSE shares.token END',
                               (owner, chat, secrets.token_urlsafe(32), updated))
                    share, = db.execute('SELECT id FROM shares WHERE owner=? AND chat=?', (owner, chat)).fetchone()
                    db.execute('DELETE FROM files WHERE share=?', (share,))
                    for key, (name, mime, size) in files.items():
                        with archive.open(key) as entry:
                            first = entry.read(CHUNK)
                            if mime not in {'application/json', 'application/octet-stream'} and not preview_matches(mime, first):
                                mime = 'application/octet-stream'
                            file = db.execute('INSERT INTO files(share,key,name,mime,size) VALUES(?,?,?,?,?)',
                                              (share, key, name, mime, size)).lastrowid
                            chunk, seq = first, 0
                            while chunk:
                                db.execute('INSERT INTO chunks VALUES(?,?,?)', (file, seq, chunk))
                                seq += 1
                                chunk = entry.read(CHUNK)
        except (BadZipFile, ValueError, UnicodeError, RecursionError, NotImplementedError, EOFError) as exc:
            raise ShareError(502, 'The chat snapshot is invalid.') from exc

    @contextmanager
    def open(self, token, key):
        # Keep the metadata and bytes on one SQLite read snapshot even if an owner
        # replaces or revokes this share during an already authorized download.
        with self.connection() as db:
            db.execute('BEGIN')
            row = db.execute('SELECT f.id,f.name,f.mime,f.size FROM files f JOIN shares s ON f.share=s.id '
                             'WHERE s.token=? AND s.deleting=0 AND f.key=?', (token, key)).fetchone()
            if row is None:
                raise ShareError(404, 'This share link is unavailable.')
            chunks = db.execute('SELECT data FROM chunks WHERE file=? ORDER BY seq', (row[0],))
            yield row[1:], (data for data, in chunks)


def preview_matches(mime, data):
    if mime == 'image/png':
        return data.startswith(b'\x89PNG\r\n\x1a\n')
    if mime == 'image/jpeg':
        return data.startswith(b'\xff\xd8\xff')
    if mime == 'application/pdf':
        return bool(re.match(rb'%PDF-[12]\.\d[ \t]*[\r\n]', data))
    return data[:4] == b'RIFF' and data[8:12] == b'WEBP'
