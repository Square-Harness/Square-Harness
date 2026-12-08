# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""In-container driver: run one untrusted experiment, report one framed JSON result.

stdin: ``{code, nonce, timeout, seed, parameters, limits}``. stdout (the protocol):
``<<<SQH-START nonce>>>`` before the code runs, then ``<<<SQH-RESULT nonce>>>``, one
JSON line and ``<<<SQH-END nonce>>>``. The code runs in a forked child; its own
stdout/stderr go to files on the size-limited tmpfs and come back as head+tail
excerpts, also when the child is killed at the memory or CPU limit (status
``memory``/``timeout``). This script is not the security boundary; the container
is, and the host kills it on overrun.

Docker runs it with no arguments: everything happens under ``/tmp``, the container's tmpfs.
The desktop app's local sandbox runs it as ``runner.py --root DIR --mpl-template DIR``: the
private scratch folder of the run takes the place of ``/tmp`` (``sqh-sandbox`` is then the
boundary).
"""
import base64
import io
import json
import linecache
import math
import os
import random
import re
import resource
import shutil
import signal
import stat
import sys
import time
import traceback

MAX_INPUT = 512 * 1024
ROOT = '/tmp'
WORK = ROOT + '/.sqh'
OUTPUT_DIR = ROOT + '/outputs'
MPL_TEMPLATE = '/opt/sandbox/mplconfig'
# Files a run may return, validated again by the host. The code runs in OUTPUT_DIR;
# files saved there (one subfolder deep) or directly in ROOT (/tmp) are collected.
KINDS = {'.png': 'figure', '.svg': 'figure', '.pdf': 'document', '.html': 'page',
         '.csv': 'data', '.txt': 'data', '.json': 'data'}
MAX_FIGURES = 8
MAX_FILES = 16
MAX_PIXELS = 4_000_000
NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')
SOURCE = '<experiment>'


class ExperimentTimeout(BaseException):
    """A BaseException, so `except Exception` in user code cannot swallow it."""


def _alarm(signum, frame):
    raise ExperimentTimeout()


def structured_result(value, limit):
    """Return the full JSON value within the return-byte allowance. Stop traversal at the first excess."""
    body = bytearray()
    active = set()

    def write(text):
        if len(text) > limit - len(body):
            raise ValueError('the structured result exceeds its byte allowance')
        raw = text.encode('utf-8')
        if len(raw) > limit - len(body):
            raise ValueError('the structured result exceeds its byte allowance')
        body.extend(raw)

    def visit(item):
        if isinstance(item, (dict, tuple, list, set, frozenset)):
            if id(item) in active:
                raise ValueError('circular structured result')
            active.add(id(item))
            mapping = isinstance(item, dict)
            write('{' if mapping else '[')
            for index, child in enumerate(item):
                if index:
                    write(',')
                if mapping:
                    visit(str(child))
                    write(':')
                    child = item[child]
                visit(child)
            write('}' if mapping else ']')
            active.remove(id(item))
        elif isinstance(item, complex):
            visit({'re': item.real, 'im': item.imag})
        elif type(item).__module__.startswith('numpy') and hasattr(item, 'tolist'):
            if getattr(item, 'size', 1) > limit - len(body):
                raise ValueError('the array exceeds its byte allowance')
            visit(item.tolist())
        else:
            if isinstance(item, int) and abs(item) >= 2 ** 63:
                item = str(item)
            elif isinstance(item, float) and not math.isfinite(item):
                item = repr(item)
            elif item is not None and not isinstance(item, (str, int, float, bool)):
                item = str(item)
            if isinstance(item, str) and len(item) > limit - len(body):
                raise ValueError('the structured string exceeds its byte allowance')
            write(json.dumps(item, ensure_ascii=False, allow_nan=False))

    visit(value)
    return json.loads(body), len(body)


def open_regular(path):
    """Open a file the experiment may have written, for reading: never through a link, and never
    a FIFO or device put there by a process that outlived the experiment (it would block)."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise OSError(f'{os.path.basename(path)} is not a regular file')
    return os.fdopen(fd, 'rb')


def copy_plain(source, target):
    """Copy a folder's files without their modes or times (the local sandbox ignores chmod and
    utime calls, which shutil.copytree would make)."""
    for folder, _, names in os.walk(source):
        here = os.path.join(target, os.path.relpath(folder, source))
        os.makedirs(here, mode=0o700, exist_ok=True)
        for name in names:
            shutil.copyfile(os.path.join(folder, name), os.path.join(here, name), follow_symlinks=False)


def read_capped(path, limit):
    """Head and tail of a captured stream so neither the start nor the end is lost."""
    try:
        with open_regular(path) as stream:
            size = os.fstat(stream.fileno()).st_size
            if size <= limit:
                return stream.read().decode('utf-8', 'replace'), False
            half = max(limit // 2, 1)
            head = stream.read(half)
            stream.seek(size - half)
            tail = stream.read(half)
    except OSError:
        return '', False
    marker = f'\n[... {size - 2 * half} bytes omitted ...]\n'
    return head.decode('utf-8', 'replace') + marker + tail.decode('utf-8', 'replace'), True


def format_error(exc, limit):
    frames = traceback.extract_tb(exc.__traceback__)
    # Keep the experiment's frames and anything it called; drop this driver's exec frame.
    while frames and frames[0].filename != SOURCE:
        frames.pop(0)
    lines = traceback.format_list(frames) + traceback.format_exception_only(type(exc), exc)
    text = ''.join(lines)
    return {'type': type(exc).__name__, 'message': str(exc)[:limit],
            'traceback': text[-limit:]}


def describe(figure):
    """A textual summary of a figure, so a text-only model can read what was plotted."""
    axes = []
    for ax in figure.get_axes():
        item = {'title': ax.get_title(), 'xlabel': ax.get_xlabel(), 'ylabel': ax.get_ylabel(),
                'xlim': [float(v) for v in ax.get_xlim()], 'ylim': [float(v) for v in ax.get_ylim()],
                'xscale': ax.get_xscale(), 'yscale': ax.get_yscale(), 'lines': []}
        for line in ax.get_lines():
            entry = {'label': '' if str(line.get_label()).startswith('_') else str(line.get_label())}
            try:
                ys = [float(y) for y in line.get_ydata()]
                finite = [y for y in ys if math.isfinite(y)]
                entry.update(points=len(ys), ymin=min(finite) if finite else None, ymax=max(finite) if finite else None)
            except (TypeError, ValueError):
                pass
            item['lines'].append(entry)
        if ax.images:
            item['images'] = len(ax.images)
        if ax.collections:
            item['collections'] = len(ax.collections)
        axes.append(item)
    return {'axes': axes}


def track_saved_figures():
    """Remember where each Matplotlib figure was saved, so a saved figure is not captured twice."""
    try:
        from matplotlib.figure import Figure
    except ImportError:
        return
    original = Figure.savefig

    def savefig(self, fname, *args, **kwargs):
        if isinstance(fname, (str, os.PathLike)):
            self.__dict__.setdefault('_sqh_paths', []).append(os.path.abspath(os.fspath(fname)))
        return original(self, fname, *args, **kwargs)
    Figure.savefig = savefig


def _entries(folder):
    try:
        return sorted(os.scandir(folder), key=lambda e: e.name)
    except OSError:
        return []


def output_files():
    """(name, entry) of the files in OUTPUT_DIR, its subfolders (as folder-name) and ROOT."""
    found = []
    for folder in (OUTPUT_DIR, ROOT):
        for entry in _entries(folder):
            if entry.name.startswith('.') or entry.path in (OUTPUT_DIR, WORK):
                continue
            if entry.is_file(follow_symlinks=False):
                found.append((entry.name, entry))
            elif folder == OUTPUT_DIR and entry.is_dir(follow_symlinks=False):
                found += [(f'{entry.name}-{inner.name}', inner) for inner in _entries(entry.path)
                          if inner.is_file(follow_symlinks=False)]
    return found


def collect(limits, warnings):
    artifacts, names, total = [], set(), 0
    budget = int(limits.get('artifact_bytes', 0))

    def add(name, kind, data, summary=None):
        nonlocal total
        if name in names:
            warnings.append(f'Skipped duplicate output name {name}')
            return
        if total + len(data) > budget:
            warnings.append(f'Skipped {name}: the artifact budget ({budget} bytes) is exhausted')
            return
        total += len(data)
        if summary is not None:
            try:
                summary, size = structured_result(summary, budget - total)
                total += size
            except (ValueError, RecursionError):
                warnings.append(f'The full metadata for {name} exceeds the remaining artifact bytes; its file was kept.')
                summary = None
        names.add(name)
        artifacts.append({'name': name, 'kind': kind, 'b64': base64.b64encode(data).decode('ascii'),
                          'summary': summary})

    candidates = output_files()
    files = [(name, entry) for name, entry in candidates if os.path.splitext(name)[1].lower() in KINDS]
    ignored = [name for name, _ in candidates if os.path.splitext(name)[1].lower() not in KINDS]
    if ignored:
        warnings.append('Ignored files of unsupported types: ' + ', '.join(ignored[:5])[:200])
    saved_paths = {os.path.abspath(entry.path) for _, entry in files}
    plt = sys.modules.get('matplotlib.pyplot')
    if plt is not None:
        # Figures already saved to a collected file are not captured again.
        numbers = [n for n in plt.get_fignums() if not set(getattr(plt.figure(n), '_sqh_paths', ())) & saved_paths]
        if len(numbers) > MAX_FIGURES:
            warnings.append(f'Only the first {MAX_FIGURES} of {len(numbers)} open figures were saved')
        for index, number in enumerate(numbers[:MAX_FIGURES], 1):
            try:
                figure = plt.figure(number)
                width, height = figure.get_size_inches()
                area = max(float(width) * float(height), 1e-6)
                dpi = max(10.0, min(100.0, math.sqrt(MAX_PIXELS / area)))
                buffer = io.BytesIO()
                figure.savefig(buffer, format='png', dpi=dpi)
                add(f'figure-{index}.png', 'figure', buffer.getvalue(), describe(figure))
            except Exception as exc:  # A broken figure must not hide the experiment's result.
                warnings.append(f'Figure {number} could not be saved: {type(exc).__name__}: {exc}'[:300])
    for name, entry in files[:MAX_FILES]:
        if not NAME.match(name):
            warnings.append(f'Ignored {name[:80]}: use simple file names (letters, digits, . _ -)')
            continue
        try:
            with open_regular(entry.path) as stream:
                data = stream.read(max(budget - total, 0) + 1)
        except OSError as exc:
            warnings.append(f'Could not read {name}: {exc}'[:300])
            continue
        add(name, KINDS[os.path.splitext(name)[1].lower()], data)
    if len(files) > MAX_FILES:
        warnings.append(f'Only the first {MAX_FILES} output files were collected')
    return artifacts


def forbid_privilege_gain():
    """prctl(PR_SET_NO_NEW_PRIVS) before any user code: irreversible and inherited.

    Docker's own no-new-privileges option breaks exec on some engines (snap Docker);
    this keeps the guarantee everywhere on Linux. On macOS (the desktop app's local sandbox)
    there is no such call; the Seatbelt profile applied before this script is the boundary.
    """
    if not sys.platform.startswith('linux'):
        return
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise OSError(ctypes.get_errno(), 'cannot set no_new_privs')
    if libc.prctl(39, 0, 0, 0, 0) != 1:  # PR_GET_NO_NEW_PRIVS (no /proc needed)
        raise OSError('no_new_privs is not in effect')


def run_experiment(request, code, timeout, seed, limits, streams):
    """In the forked child: run the code, collect its files, return the result (never raises)."""
    try:  # The child, not this driver, is the one the kernel picks at the memory limit.
        with open('/proc/self/oom_score_adj', 'w') as adjust:
            adjust.write('1000')
    except OSError:
        pass
    # Backstop if the host session dies: busy code that ignores the alarm still gets SIGXCPU.
    cpu = int(math.ceil(timeout * max(1.0, float(limits.get('cpus', 1))))) + 2
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 2))
    output_bytes = int(limits.get('output_bytes', 20000))
    namespace = {'__name__': '__main__', '__builtins__': __builtins__, 'OUTPUT_DIR': OUTPUT_DIR,
                 'SEED': seed, 'PARAMS': request.get('parameters') or {}}
    if seed is not None:
        random.seed(seed)
        try:
            import numpy
            numpy.random.seed(int(seed) % 2 ** 32)
        except ImportError:
            pass
    linecache.cache[SOURCE] = (len(code), None, code.splitlines(True), SOURCE)
    os.chdir(OUTPUT_DIR)  # plt.savefig('plot.png') lands where it is collected
    track_saved_figures()

    status, error, warnings = 'ok', None, []
    started = time.perf_counter()
    signal.signal(signal.SIGALRM, _alarm)
    signal.signal(signal.SIGXCPU, _alarm)
    signal.setitimer(signal.ITIMER_REAL, timeout)
    try:
        try:
            exec(compile(code, SOURCE, 'exec'), namespace)
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, signal.SIG_IGN)
            signal.signal(signal.SIGXCPU, signal.SIG_IGN)
    except ExperimentTimeout as exc:
        status, error = 'timeout', format_error(exc, output_bytes)
        error.update(type='TimeoutError', message=f'Execution exceeded the {timeout:g} s limit')
    except SystemExit as exc:
        if exc.code not in (None, 0):
            status, error = 'error', {'type': 'SystemExit', 'message': f'exit status {exc.code!r}', 'traceback': ''}
    except BaseException as exc:  # Report every user failure, MemoryError included.
        status, error = 'error', format_error(exc, output_bytes)
    elapsed = time.perf_counter() - started

    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except (OSError, ValueError):
        pass
    result = {'status': status, 'error': error, 'elapsed_seconds': round(elapsed, 4)}
    if 'RESULT' in namespace:
        artifact_bytes = int(limits.get('artifact_bytes', 0))
        capacity = max(output_bytes, artifact_bytes)
        try:
            result['result'], size = structured_result(namespace['RESULT'], capacity)
            if size > output_bytes:
                limits = dict(limits, artifact_bytes=artifact_bytes - size)
        except (ValueError, RecursionError, OverflowError, TypeError) as exc:
            result['result'] = {'unavailable': True, 'reason': str(exc), 'byte_limit': capacity}
            warnings.append('RESULT could not be returned in full. Return smaller pieces in separate runs.')
    try:
        result['artifacts'] = collect(limits, warnings)
    except Exception as exc:
        warnings.append(f'Output collection failed: {type(exc).__name__}: {exc}'[:300])
        result['artifacts'] = []
    for label, path in streams.items():
        result[label], result[label + '_truncated'] = read_capped(path, output_bytes)
    result['warnings'] = bounded_warnings(warnings, int(limits.get('output_bytes', 20000)))
    return result



def bounded_warnings(warnings, budget):
    result, remaining = [], budget
    for index, warning in enumerate(warnings):
        size = len(warning.encode('utf-8'))
        if size > remaining:
            result.append(f'{len(warnings) - index} further warnings exceeded the diagnostic byte limit.')
            break
        result.append(warning)
        remaining -= size
    return result


def stopped_result(status_code, timeout, elapsed, limits, streams, killed_at_deadline):
    """In the driver: the child died without reporting (memory or CPU kill). Keep what it printed."""
    warnings = []
    signum = os.WTERMSIG(status_code) if os.WIFSIGNALED(status_code) else None
    if killed_at_deadline or signum == signal.SIGXCPU or (signum == signal.SIGKILL and elapsed >= timeout):
        status, error = 'timeout', {'type': 'TimeoutError', 'traceback': '',
                                    'message': f'Execution exceeded the {timeout:g} s limit and was killed'}
    elif signum == signal.SIGKILL:
        status, error = 'memory', {'type': 'MemoryError', 'traceback': '', 'message': 'Killed at the memory limit'}
    else:
        detail = f'signal {signum}' if signum else f'status {os.WEXITSTATUS(status_code)}'
        status, error = 'error', {'type': 'ProcessExit', 'traceback': '',
                                  'message': f'The interpreter exited ({detail}) before reporting'}
    result = {'status': status, 'error': error, 'elapsed_seconds': round(elapsed, 4)}
    try:  # Files it saved are still on the tmpfs; open figures died with it.
        result['artifacts'] = collect(limits, warnings)
    except Exception as exc:
        warnings.append(f'Output collection failed: {type(exc).__name__}: {exc}'[:300])
        result['artifacts'] = []
    for label, path in streams.items():
        result[label], result[label + '_truncated'] = read_capped(path, int(limits.get('output_bytes', 20000)))
    result['warnings'] = bounded_warnings(warnings, int(limits.get('output_bytes', 20000)))
    return result


def configure(argv):
    """``--root DIR`` and ``--mpl-template DIR`` (the local sandbox); none for Docker."""
    global ROOT, WORK, OUTPUT_DIR, MPL_TEMPLATE
    arguments = list(argv)
    while arguments:
        option, value = arguments.pop(0), (arguments.pop(0) if arguments else '')
        if option not in ('--root', '--mpl-template') or not os.path.isabs(value):
            raise SystemExit('usage: runner.py [--root DIR] [--mpl-template DIR] (absolute paths)')
        if option == '--root':
            ROOT = os.path.realpath(value)
            WORK, OUTPUT_DIR = ROOT + '/.sqh', ROOT + '/outputs'
        else:
            MPL_TEMPLATE = value


def main():
    configure(sys.argv[1:])
    forbid_privilege_gain()  # Fails closed: no result, so the host reports a sandbox error.
    protocol = os.fdopen(os.dup(1), 'wb', buffering=0)  # Not inherited by subprocesses (O_CLOEXEC).
    raw = sys.stdin.buffer.read(MAX_INPUT + 1)
    request = json.loads(raw[:MAX_INPUT].decode('utf-8'))
    nonce = str(request['nonce'])
    code = str(request['code'])
    timeout = float(request['timeout'])
    seed = request.get('seed')
    limits = request.get('limits') or {}

    os.makedirs(WORK, mode=0o700, exist_ok=True)
    os.makedirs(OUTPUT_DIR, mode=0o700, exist_ok=True)
    if os.path.isdir(MPL_TEMPLATE):
        copy_plain(MPL_TEMPLATE, WORK + '/mpl')
        os.environ['MPLCONFIGDIR'] = WORK + '/mpl'
    streams = {}
    for fd, label in ((1, 'stdout'), (2, 'stderr')):
        path = f'{WORK}/{label}'
        target = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.dup2(target, fd)
        os.close(target)
        streams[label] = path
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)
    os.close(null)
    sys.stdin = open(0, 'r', closefd=False)
    sys.stdout = io.TextIOWrapper(io.FileIO(1, 'w', closefd=False), encoding='utf-8',
                                  errors='backslashreplace', line_buffering=True)
    sys.stderr = io.TextIOWrapper(io.FileIO(2, 'w', closefd=False), encoding='utf-8',
                                  errors='backslashreplace', line_buffering=True)

    protocol.write(f'<<<SQH-START {nonce}>>>\n'.encode())
    result_path = WORK + '/result.json'
    started = time.monotonic()
    # The code runs in a child: at the memory or CPU limit the kernel kills the child, and this
    # driver (PID 1) still reports what it printed and saved before it stopped.
    child = os.fork()
    if child == 0:
        protocol.close()
        try:
            result = run_experiment(request, code, timeout, seed, limits, streams)
            body = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
            fd = os.open(result_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(body.encode('utf-8'))
        except BaseException:
            os._exit(70)
        os._exit(0)  # Skip user atexit handlers and non-daemon threads.
    deadline = started + timeout + 1.5  # Before the host's own deadline (timeout + 3 s).
    killed = False
    while True:
        pid, status_code = os.waitpid(child, os.WNOHANG)
        if pid:
            break
        if not killed and time.monotonic() > deadline:
            os.kill(child, signal.SIGKILL)  # Code that ignored the alarm (a long C call).
            killed = True
        time.sleep(0.01)
    elapsed = time.monotonic() - started
    body = None
    if os.WIFEXITED(status_code) and os.WEXITSTATUS(status_code) == 0 and not killed:
        try:
            with open_regular(result_path) as stream:
                body = stream.read()
        except OSError:
            body = None
    if body is None:
        body = json.dumps(stopped_result(status_code, timeout, elapsed, limits, streams, killed),
                          ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
    protocol.write(f'<<<SQH-RESULT {nonce}>>>\n'.encode() + body + f'\n<<<SQH-END {nonce}>>>\n'.encode())
    protocol.flush()
    os._exit(0)


if __name__ == '__main__':
    main()
