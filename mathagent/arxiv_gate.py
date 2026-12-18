# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Coordinate arXiv transfers. Share only timing, tickets and the public crawler policy."""
from contextlib import contextmanager, ExitStack
from email.utils import parsedate_to_datetime
import hashlib
import math
import os
from pathlib import Path
import secrets
import stat
import struct
import threading
import time

# Shared minimum between starts. The website's crawler delay applies between
# website visits. An API request inside that delay does not restart it.
GAP = 3.0
CRAWL = 15.0
MAX_RETRY = 60.0
POLL = 0.05
_local = threading.Lock()
# Earliest global / site / API starts, then last site / API dispatch.
_format = struct.Struct('!ddddd')
_times = [0.] * 5


class RetryLater(Exception):
    """The service is still refusing transfers beyond the automatic retry window."""


def retry_delay(value, fallback):
    try:
        delay = float(value) if value.isascii() and value.isdigit() else parsedate_to_datetime(value).timestamp() - time.time()
        if math.isfinite(delay):
            return max(CRAWL, delay)
    except (TypeError, ValueError, OverflowError, OSError):
        pass
    return fallback


@contextmanager
def _lock(fd, pause):
    if fd is None:
        while not _local.acquire(blocking=False):
            pause(POLL)
        try:
            yield
        finally:
            _local.release()
    else:
        import fcntl
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                pause(POLL)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)


def _file(stack, folder, name, flags):
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o660, dir_fd=folder)
    stack.callback(os.close, fd)
    info = os.fstat(fd)
    if info.st_nlink == 0:
        raise FileNotFoundError
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o007:
        raise OSError('Invalid arXiv admission file')
    return fd


def _folder(stack, directory):
    if os.name != 'posix' or not Path(directory).is_absolute():
        raise OSError('Invalid arXiv admission directory')
    # Operator-owned run directory, writable only by trusted backend services.
    folder = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    stack.callback(os.close, folder)
    info = os.fstat(folder)
    if info.st_uid not in (0, os.getuid()) or info.st_mode & 0o007:
        raise OSError('Untrusted arXiv admission directory')
    return folder


def _policy_expiry(headers):
    """Cap a public policy at one day and honor shorter server limits."""
    now = time.time()
    if ('content-range' in headers or 'no-cache' in headers.get('pragma', '').lower()
            or any(v.strip() not in ('', 'accept-encoding', 'user-agent') for v in headers.get('vary', '').lower().split(','))):
        return now
    try:
        ttl = 86400
        for item in headers.get('cache-control', '').lower().split(','):
            name, _, value = item.partition('=')
            if name.strip() in ('private', 'no-store', 'no-cache'):
                return now
            if name.strip() in ('s-maxage', 'max-age'):
                ttl = min(ttl, int(value.strip(' "')))
        age = int(headers.get('age', 0))
        if age < 0:
            return now
        if 'date' in headers:
            age = max(age, now - parsedate_to_datetime(headers['date']).timestamp())
        expiry = now + ttl - age
        if 'expires' in headers:
            expiry = min(expiry, parsedate_to_datetime(headers['expires']).timestamp())
        return expiry
    except (ValueError, TypeError, OverflowError, OSError):
        return now


def robots(fetch, pause, rules):
    """Refresh only the public crawler policy, through the requesting job's ordinary charged transport."""
    from . import __version__
    url, limit = 'https://arxiv.org/robots.txt', 512_000
    with ExitStack() as stack:
        folder = _folder(stack, os.environ['SH_ARXIV_GATE_DIR'])
        # Lock the directory, never the transfer clock that fetch itself needs.
        stack.enter_context(_lock(folder, pause))
        try:
            fd = _file(stack, folder, 'robots', os.O_RDONLY)
        except FileNotFoundError:
            pass
        else:
            # SHA-256 binds user-agent version, absolute expiry (8-byte double) and exact response bytes.
            data = os.pread(fd, limit + 41, 0)
            if 40 < len(data) <= limit + 40 and data[:32] == hashlib.sha256(__version__.encode() + data[32:]).digest():
                expiry, = struct.unpack('!d', data[32:40])
                if 0 < expiry - time.time() <= 86400:
                    rules.parse(data[40:].decode('utf-8', errors='replace').splitlines())
                    return expiry
        headers = {}
        body, content_type, final = fetch(url, max_bytes=limit, _robots=False, _policy_headers=headers)
        if ('content-length' in headers and headers.get('content-encoding', 'identity').lower() == 'identity'
                and int(headers['content-length']) != len(body)):
            raise ValueError('Incomplete arXiv crawler policy')
        rules.parse(body.decode('utf-8', errors='replace').splitlines())
        if not headers or final != url or content_type.partition(';')[0].strip() != 'text/plain':
            return float('inf')
        expiry = _policy_expiry(headers)
        if expiry <= time.time() or not (rules.entries or rules.default_entry):
            return expiry
        payload = struct.pack('!d', expiry) + body
        data = hashlib.sha256(__version__.encode() + payload).digest() + payload
        pending = secrets.token_hex(8) + '.tmp'
        fd = _file(stack, folder, pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
        try:
            os.fchmod(fd, 0o640)
            if os.write(fd, data) != len(data):
                raise OSError('Cannot store arXiv crawler policy')
            os.replace(pending, 'robots', src_dir_fd=folder, dst_dir_fd=folder)
        except BaseException:
            os.unlink(pending, dir_fd=folder)
            raise
        return expiry


@contextmanager
def _queue(lane):
    directory = os.environ.get('SH_ARXIV_GATE_DIR')
    if directory is None:
        yield None, None, None
        return
    import fcntl
    ticket = f'{time.monotonic_ns():020d}-{lane}-{secrets.token_hex(8)}.wait'
    with ExitStack() as stack:
        folder = _folder(stack, directory)
        clock = _file(stack, folder, 'clock', os.O_RDWR)
        # A crash while creating a ticket must never publish an unreadable waiter.
        pending = ticket + '.tmp'
        fd = _file(stack, folder, pending, os.O_RDWR | os.O_CREAT | os.O_EXCL)
        try:
            os.fchmod(fd, 0o660)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            os.rename(pending, ticket, src_dir_fd=folder, dst_dir_fd=folder)
        except BaseException:
            os.unlink(pending, dir_fd=folder)
            raise
        stack.callback(os.unlink, ticket, dir_fd=folder)
        yield folder, clock, ticket


def _older_ready(folder, ticket, times, now):
    if ticket is None:
        return False
    import fcntl
    for name in sorted(os.listdir(folder)):
        if name >= ticket:
            break
        if not name.endswith('.wait') or name[20:23] not in ('-1-', '-2-'):
            continue
        try:
            with ExitStack() as stack:
                fd = _file(stack, folder, name, os.O_RDONLY)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    if times[int(name[21])] <= now:
                        return True
                else:
                    # No owner, e.g. a backend exited while queued.
                    os.unlink(name, dir_fd=folder)
        except FileNotFoundError:
            continue
    return False


def _read(fd):
    if fd is None:
        return _times
    raw = os.pread(fd, _format.size + 1, 0)
    if not raw:
        return [0.] * 5
    if len(raw) != _format.size:
        raise OSError('Invalid arXiv clock')
    times = list(_format.unpack(raw))
    if not all(math.isfinite(t) and t >= 0 for t in times):
        raise OSError('Invalid arXiv clock')
    return times


def _save(fd, times):
    if fd is not None and os.pwrite(fd, _format.pack(*times), 0) != _format.size:
        raise OSError('Cannot store arXiv clock')


def transfer(api, interval, pause, reserve, send, fallback):
    """One local waiter per lane. Hold the shared grant through return or failure."""
    lane = 2 if api else 1
    interval = max(interval, GAP if api else CRAWL)
    with _queue(lane) as (folder, clock, ticket):
        while True:
            with _lock(clock, pause):
                times = _read(clock)
                now = time.monotonic()
                if times[0] - now > MAX_RETRY:
                    raise RetryLater(times[0])
                delay = max(times[0], times[lane]) - now
                if times[lane + 2]:
                    delay = max(delay, times[lane + 2] + interval - now)
                if delay <= 0 and not _older_ready(folder, ticket, times, now):
                    def mark_start():
                        start = time.monotonic()
                        times[0], times[lane], times[lane + 2] = start + GAP, start + interval, start
                        _save(clock, times)

                    reserve()
                    # Reserve before connecting, then date the next allowance
                    # from the real HTTP dispatch, after DNS and TLS.
                    mark_start()
                    response = send(mark_start)
                    status, headers, _ = response
                    if status == 429:
                        delay = retry_delay(headers.get('retry-after', ''), fallback)
                        times[0] = time.monotonic() + delay
                        _save(clock, times)
                    return response
            pause(delay if delay > 0 else POLL)
