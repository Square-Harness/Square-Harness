# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""In-container driver: run one untrusted experiment, report one framed JSON result.

stdin: ``{code, nonce, timeout, seed, parameters, limits}``. stdout (the protocol):
``<<<SQH-START nonce>>>`` before the code runs, then ``<<<SQH-RESULT nonce>>>``, one
JSON line and ``<<<SQH-END nonce>>>``. The code runs in a forked child; its own
stdout/stderr go to files on the size-limited tmpfs and come back as head+tail
excerpts, also when the child is killed at the memory or CPU limit (status
``memory``/``timeout``). The child sends its result through a pipe, never the tmpfs
the code may have filled: first without the open figures, then with them, so that a
finished run whose figures could not be rendered in time keeps its result. This script
is not the security boundary; the container is, and the host kills it on overrun.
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
import select
import shutil
import signal
import sys
import time
import traceback
import types
import weakref

MAX_INPUT = 512 * 1024
WORK = '/tmp/.sqh'
OUTPUT_DIR = '/tmp/outputs'
MPL_TEMPLATE = '/opt/sandbox/mplconfig'
# Files a run may return, validated again by the host. The code runs in OUTPUT_DIR;
# files saved there (one subfolder deep) or directly in /tmp are collected.
KINDS = {'.png': 'figure', '.svg': 'figure', '.pdf': 'document', '.html': 'page',
         '.csv': 'data', '.txt': 'data', '.json': 'data'}
MAX_FIGURES = 8
MAX_PIXELS = 4_000_000
NAME_CHARACTERS = 64  # the host's ARTIFACT_NAME, the interface and its file route use the same rule
NAME = re.compile(rf'^[A-Za-z0-9][A-Za-z0-9._-]{{0,{NAME_CHARACTERS - 1}}}$')
SOURCE = '<experiment>'


class ExperimentTimeout(BaseException):
    """A BaseException, so `except Exception` in user code cannot swallow it."""


def _alarm(signum, frame):
    raise ExperimentTimeout()


class TooLarge(ValueError):
    """RESULT does not fit its byte allowance: returning it in smaller pieces is the remedy."""


def structured_result(value, limit):
    """Return the full JSON value within the return-byte allowance. Stop traversal at the first excess."""
    body = bytearray()
    active = set()

    def write(text):
        if len(text) > limit - len(body):
            raise TooLarge('the structured result exceeds its byte allowance')
        raw = text.encode('utf-8')
        if len(raw) > limit - len(body):
            raise TooLarge('the structured result exceeds its byte allowance')
        body.extend(raw)

    def visit(item):
        if isinstance(item, (dict, tuple, list, set, frozenset)):
            if id(item) in active:
                raise ValueError('circular structured result')
            active.add(id(item))
            mapping = isinstance(item, dict)
            write('{' if mapping else '[')
            keys = set()
            for index, child in enumerate(item):
                if index:
                    write(',')
                if mapping:
                    key = str(child)
                    if len(key) > limit - len(body):
                        raise TooLarge('the structured string exceeds its byte allowance')
                    key = readable(key)
                    if key in keys:  # two keys written the same way: one value would be lost
                        raise ValueError(f'two keys of a mapping are written the same way ({key[:80]!r}), '
                                         'so the result cannot be returned faithfully')
                    keys.add(key)
                    visit(key)
                    write(':')
                    child = item[child]
                visit(child)
            write('}' if mapping else ']')
            active.remove(id(item))
        elif isinstance(item, complex):
            visit({'re': item.real, 'im': item.imag})
        elif type(item).__module__.startswith('numpy') and hasattr(item, 'tolist'):
            if getattr(item, 'size', 1) > limit - len(body):
                raise TooLarge('the array exceeds its byte allowance')
            visit(item.tolist())
        else:
            if isinstance(item, int) and abs(item) >= 2 ** 63:
                item = str(item)
            elif isinstance(item, float) and not math.isfinite(item):
                item = repr(item)
            elif item is not None and not isinstance(item, (str, int, float, bool)):
                item = str(item)
            if isinstance(item, str):
                # Before readable(), which copies the string; write() checks the encoded size after.
                if len(item) > limit - len(body):
                    raise TooLarge('the structured string exceeds its byte allowance')
                item = readable(item)
            write(json.dumps(item, ensure_ascii=False, allow_nan=False))

    visit(value)
    return json.loads(body), len(body)


def read_capped(path, limit):
    """Head and tail of a captured stream so neither the start nor the end is lost."""
    try:
        size = os.path.getsize(path)
        with open(path, 'rb') as stream:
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


def readable(text):
    """Text that encodes as UTF-8. Undecodable bytes (a file name, surrogateescape) are shown escaped, as \\xe9."""
    try:
        return text.encode('utf-8', 'surrogateescape').decode('utf-8', 'backslashreplace')
    except UnicodeEncodeError:  # a lone surrogate that is not an escaped byte
        return text.encode('utf-8', 'backslashreplace').decode('utf-8')


def format_error(exc, limit):
    frames = traceback.extract_tb(exc.__traceback__)
    # Keep the experiment's frames and anything it called; drop this driver's exec frame.
    while frames and frames[0].filename != SOURCE:
        frames.pop(0)
    lines = traceback.format_list(frames) + traceback.format_exception_only(type(exc), exc)
    text = readable(''.join(lines))
    return {'type': type(exc).__name__, 'message': readable(str(exc))[:limit],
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


# Copies of the files a figure was saved to under a name that is not returned (a space, an accent, a folder
# not collected): the bytes as written, taken at the save, so the figure returned is the one saved even if the
# code changes or closes it afterwards. Bounded by the figure count and artifact bytes when they are taken.
RECOVERED = []  # Keep the saved bytes, but only a weak reference to the figure that wrote them.
RECOVERY_WARNINGS = []


def returned_name(path):
    """The name under which output_files() would return the file at ``path``, or None if it is not collected."""
    folder, base = os.path.split(path)
    if folder in (OUTPUT_DIR, '/tmp'):
        return base
    parent, sub = os.path.split(folder)
    return f'{sub}-{base}' if parent == OUTPUT_DIR else None


def returnable(path):
    name = returned_name(path)
    return bool(name and NAME.match(name) and os.path.splitext(name)[1].lower() in KINDS)


def track_saved_figures(limits):
    """Remember where each Matplotlib figure was saved, so a saved figure is not captured twice, and copy the
    file of a figure saved only under a name that cannot be returned."""
    try:
        from matplotlib.figure import Figure
    except ImportError:
        return
    original = Figure.savefig
    budget = int(limits.get('artifact_bytes', 0))
    count = min(MAX_FIGURES, int(limits.get('max_artifacts', MAX_FIGURES)))

    def savefig(self, fname, *args, **kwargs):
        if not isinstance(fname, (str, os.PathLike)):
            return original(self, fname, *args, **kwargs)
        path = os.path.abspath(os.fspath(fname))
        written = [path]
        if kwargs.get('format') is None and not os.path.splitext(path)[1][1:]:
            # Like Matplotlib, which then writes the file with its default format's extension.
            import matplotlib
            written.append(path.rstrip('.') + '.' + str(matplotlib.rcParams['savefig.format']))
        self.__dict__.setdefault('_sqh_paths', []).extend(written)
        value = original(self, fname, *args, **kwargs)
        if not any(returnable(p) for p in written):
            recover(self, written, budget, count)
        return value
    Figure.savefig = savefig


def recover(figure, written, budget, count):
    """Copy the file just written for ``figure`` under a name that is not returned, within the budgets."""
    path = next((p for p in written if os.path.isfile(p)), None)
    ext = os.path.splitext(path or '')[1].lower()
    label = os.path.basename(path or written[0])[:80]
    if path is None or KINDS.get(ext) != 'figure':
        RECOVERY_WARNINGS.append(f'{label} was not returned: its name or type cannot be returned, and only '
                                 f'{", ".join(e for e, k in KINDS.items() if k == "figure")} figures are copied.')
        return
    prune_recovered(replacing=path)
    used = sum(len(r['data']) for r in RECOVERED)
    if len(RECOVERED) >= count or used >= budget:
        RECOVERY_WARNINGS.append(f'{label} was not returned: the figure count or artifact budget is used up.')
        return
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(stream.fileno())
            data = stream.read(budget - used + 1)
    except OSError as exc:
        RECOVERY_WARNINGS.append(f'{label} was not returned: {exc}'[:300])
        return
    if len(data) > budget - used:
        RECOVERY_WARNINGS.append(f'{label} was not returned: it exceeds the remaining artifact bytes.')
        return
    try:
        summary = describe(figure)
    except Exception:
        summary = None
    RECOVERED.append({'path': path, 'ext': ext, 'data': data, 'summary': summary, 'owner': weakref.ref(figure),
                      'stamp': (info.st_size, info.st_mtime_ns)})


def prune_recovered(replacing=None):
    """Release stale copies before budgeting another save and before returning the final files."""
    kept = []
    for item in RECOVERED:
        path = item['path']
        if path == replacing:
            continue
        try:
            info = os.stat(path, follow_symlinks=False)
        except FileNotFoundError:
            continue
        except OSError:
            pass
        else:
            if (info.st_size, info.st_mtime_ns) == item['stamp']:
                kept.append(item)
                continue
        RECOVERY_WARNINGS.append(f'{os.path.basename(path)[:80]} was not returned: it changed after the figure '
                                 'was saved to it.')
    RECOVERED[:] = kept


def _entries(folder):
    try:
        return sorted(os.scandir(folder), key=lambda e: e.name)
    except OSError:
        return []


def output_files():
    """(name, entry) of the files in OUTPUT_DIR, its subfolders (as folder-name) and /tmp."""
    found = []
    for folder in (OUTPUT_DIR, '/tmp'):
        for entry in _entries(folder):
            if entry.name.startswith('.') or entry.path in (OUTPUT_DIR, WORK):
                continue
            if entry.is_file(follow_symlinks=False):
                found.append((entry.name, entry))
            elif folder == OUTPUT_DIR and entry.is_dir(follow_symlinks=False):
                found += [(f'{entry.name}-{inner.name}', inner) for inner in _entries(entry.path)
                          if inner.is_file(follow_symlinks=False)]
    return found


def temporary_space_full():
    """A warning when the code filled the tmpfs, where its files and captured output live; else None."""
    try:
        space = os.statvfs('/tmp')
    except OSError:
        return None
    if space.f_bavail:
        return None
    return (f'The temporary space (/tmp, {space.f_blocks * space.f_frsize // 2 ** 20} MB) is full: writing there failed '
            '(No space left on device), so files and printed output may be incomplete.')


def collect(limits, warnings, before_figures=None):
    """The run's files, then its open figures. ``before_figures(artifacts)`` is called once there are figures
    to render, so that the caller can report what it has before rendering takes time."""
    artifacts, names, total = [], set(), 0
    budget = int(limits.get('artifact_bytes', 0))

    def add(name, kind, data, summary=None, *, source=None):
        """True when the file is returned; False when it is skipped (duplicate name, budget)."""
        nonlocal total
        if name.lower() in names:  # the host keeps one file per name up to letter case
            warnings.append(f'Skipped duplicate output name {name}')
            return False
        if total + len(data) > budget:
            warnings.append(f'Skipped {source or name}: it exceeds the remaining {budget - total} artifact bytes')
            return False
        total += len(data)
        if summary is not None:
            try:
                summary, size = structured_result(summary, budget - total)
                total += size
            except (ValueError, RecursionError):
                warnings.append(f'The full metadata for {name} exceeds the remaining artifact bytes; its file was kept.')
                summary = None
        names.add(name.lower())
        artifacts.append({'name': name, 'kind': kind, 'b64': base64.b64encode(data).decode('ascii'),
                          'summary': summary})
        return True

    candidates = output_files()
    files = [(name, entry) for name, entry in candidates if os.path.splitext(name)[1].lower() in KINDS]
    ignored = [name for name, _ in candidates if os.path.splitext(name)[1].lower() not in KINDS]
    if ignored:
        warnings.append('Ignored files of unsupported types: ' + ', '.join(ignored[:5])[:200])
    # Explicit outputs take precedence over implicit captures under both budgets.
    saved_paths = set()  # files returned: a figure saved to one of them is not captured again
    maximum = limits.get('max_artifacts', len(files) + MAX_FIGURES)
    for position, (name, entry) in enumerate(files):
        if len(artifacts) >= maximum:
            warnings.append(f'File count limit reached. Omitted {len(files) - position} files starting with {name[:80]}')
            break
        if not NAME.match(name):
            is_figure = KINDS.get(os.path.splitext(name)[1].lower()) == 'figure'
            warnings.append(f'Ignored {name[:80]}: a returned file name has at most {NAME_CHARACTERS} characters, '
                            'starts with a letter or digit and uses only letters, digits, . _ - (no spaces or '
                            'accents).' + (' A Matplotlib figure saved under it can be returned as figure-N with its '
                                           'extension instead.' if is_figure else ''))
            continue
        try:
            fd = os.open(entry.path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, 'rb') as stream:
                data = stream.read(max(budget - total, 0) + 1)
        except OSError as exc:
            warnings.append(f'Could not read {name}: {exc}'[:300])
            continue
        if add(name, KINDS[os.path.splitext(name)[1].lower()], data):
            saved_paths.add(os.path.abspath(entry.path))
    def free(ext):
        index = 1
        while f'figure-{index}{ext}' in names:
            index += 1
        return f'figure-{index}{ext}'

    prune_recovered()
    warnings.extend(RECOVERY_WARNINGS)
    returned_copies = []
    for item in RECOVERED:
        if len(artifacts) >= maximum:
            warnings.append('File count limit reached: a figure saved under a refused name was not returned.')
            break
        if add(free(item['ext']), 'figure', item['data'], item['summary'],
               source=os.path.basename(item['path'])[:80]):
            returned_copies.append(item['owner'])
    plt = sys.modules.get('matplotlib.pyplot')
    # Open figures not already returned through a saved file or a copy above.
    figures = [plt.figure(n) for n in plt.get_fignums()] if plt is not None else []
    figures = [f for f in figures if not any(owner() is f for owner in returned_copies)
               and not set(getattr(f, '_sqh_paths', ())) & saved_paths]
    if figures:
        if before_figures is not None:
            before_figures(list(artifacts))
        room = max(0, min(MAX_FIGURES - len(returned_copies), maximum - len(artifacts)))
        if len(figures) > room:
            warnings.append(f'Only the first {room} of {len(figures)} figures were saved')
        for figure in figures[:room]:
            number = getattr(figure, 'number', '?')
            try:
                width, height = figure.get_size_inches()
                area = max(float(width) * float(height), 1e-6)
                dpi = max(10.0, min(100.0, math.sqrt(MAX_PIXELS / area)))
                buffer = io.BytesIO()
                figure.savefig(buffer, format='png', dpi=dpi)
                add(free('.png'), 'figure', buffer.getvalue(), describe(figure), source=f'open figure {number}')
            except Exception as exc:  # A broken figure must not hide the experiment's result.
                warnings.append(f'Figure {number} could not be saved: {type(exc).__name__}: {exc}'[:300])
    return artifacts


def forbid_privilege_gain():
    """prctl(PR_SET_NO_NEW_PRIVS) before any user code: irreversible and inherited.

    Docker's own no-new-privileges option breaks exec on some engines (snap Docker);
    this keeps the guarantee everywhere.
    """
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise OSError(ctypes.get_errno(), 'cannot set no_new_privs')
    with open('/proc/self/status') as status:
        if 'NoNewPrivs:\t1' not in status.read():
            raise OSError('no_new_privs is not in effect')


def run_experiment(request, code, timeout, seed, limits, streams, send=None):
    """In the forked child: run the code, collect its files, return the result (never raises).

    ``send(result)`` receives the result once before the open figures are rendered: the code has finished,
    and rendering may still reach the time or memory limit."""
    try:  # The child, not this driver, is the one the kernel picks at the memory limit.
        with open('/proc/self/oom_score_adj', 'w') as adjust:
            adjust.write('1000')
    except OSError:
        pass
    # Backstop if the host session dies: busy code that ignores the alarm still gets SIGXCPU.
    cpu = int(math.ceil(timeout * max(1.0, float(limits.get('cpus', 1))))) + 2
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 2))
    output_bytes = int(limits.get('output_bytes', 20000))
    # The code runs as the real __main__ module, as with `python -c`: pickle, multiprocessing and typing
    # find what it defines through sys.modules['__main__'] (this child only; the driver keeps its own).
    main = types.ModuleType('__main__')
    main.__dict__.update({'__builtins__': __builtins__, 'OUTPUT_DIR': OUTPUT_DIR,
                          'SEED': seed, 'PARAMS': request.get('parameters') or {}})
    sys.modules['__main__'] = main
    namespace = main.__dict__
    if seed is not None:
        random.seed(seed)
        try:
            import numpy
            numpy.random.seed(int(seed) % 2 ** 32)
        except ImportError:
            pass
    linecache.cache[SOURCE] = (len(code), None, code.splitlines(True), SOURCE)
    os.chdir(OUTPUT_DIR)  # plt.savefig('plot.png') lands where it is collected
    track_saved_figures(limits)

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
    if full := temporary_space_full():
        warnings.append(full)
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
            # Only a size overrun is cured by smaller pieces; any other cause (two keys written the same way,
            # a cycle, a nesting too deep) is named, so that the code is changed rather than split.
            warnings.append('RESULT could not be returned in full. Return smaller pieces in separate runs.'
                            if isinstance(exc, TooLarge) else f'RESULT could not be returned: {exc}'[:300])

    def finish(value, artifacts, notes):
        value = dict(value, artifacts=artifacts)
        for label, path in streams.items():
            value[label], value[label + '_truncated'] = read_capped(path, output_bytes)
        value['warnings'] = bounded_warnings(notes, output_bytes)
        return value

    def before_figures(artifacts):
        if send is not None:
            send(finish(result, artifacts, warnings + [
                'The open figures were not saved: the run stopped while rendering them. Save each figure with '
                'plt.savefig, smaller, or close the ones not needed.']))

    try:
        artifacts = collect(limits, warnings, before_figures)
    except Exception as exc:
        warnings.append(f'Output collection failed: {type(exc).__name__}: {exc}'[:300])
        artifacts = []
    return finish(result, artifacts, warnings)



def bounded_warnings(warnings, budget):
    result, remaining = [], budget
    for index, warning in enumerate(warnings):
        warning = readable(warning)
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
    if full := temporary_space_full():
        warnings.append(full)
    try:  # Files it saved are still on the tmpfs; open figures died with it.
        result['artifacts'] = collect(limits, warnings)
    except Exception as exc:
        warnings.append(f'Output collection failed: {type(exc).__name__}: {exc}'[:300])
        result['artifacts'] = []
    for label, path in streams.items():
        result[label], result[label + '_truncated'] = read_capped(path, int(limits.get('output_bytes', 20000)))
    result['warnings'] = bounded_warnings(warnings, int(limits.get('output_bytes', 20000)))
    return result


def main():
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
        shutil.copytree(MPL_TEMPLATE, WORK + '/mpl', dirs_exist_ok=True)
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
    started = time.monotonic()
    # The code runs in a child: at the memory or CPU limit the kernel kills the child, and this
    # driver (PID 1) still reports what it printed and saved before it stopped. The child sends
    # length-prefixed results through a pipe; the last complete one is kept.
    reader, writer = os.pipe()
    child = os.fork()
    if child == 0:
        protocol.close()
        os.close(reader)
        channel = os.fdopen(writer, 'wb')
        origin = os.getpid()

        def send(value):
            if os.getpid() != origin:  # A process the code forked and did not end: one result, one writer.
                return
            body = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
            channel.write(len(body).to_bytes(8, 'big') + body)
            channel.flush()
        try:
            send(run_experiment(request, code, timeout, seed, limits, streams, send))
        except BaseException:
            os._exit(70)
        os._exit(0)  # Skip user atexit handlers and non-daemon threads.
    os.close(writer)
    os.set_blocking(reader, False)
    # A frame larger than the host reads is not a result: the code wrote into the pipe itself.
    frame_bytes = int(limits.get('result_bytes') or 0)
    pending, body = bytearray(), None
    closed = garbled = False

    def receive(wait, until):
        """Read the pipe until it is empty or ``until`` (monotonic) passes: code that keeps writing into
        it cannot hold the driver past its deadline."""
        nonlocal body, closed, garbled
        while not closed and select.select([reader], [], [], wait)[0]:
            try:
                chunk = os.read(reader, 1 << 20)
            except BlockingIOError:
                return
            if not chunk:  # Every writer closed it; a closed pipe stays readable, so stop selecting it.
                closed = True
                return
            if not garbled:  # Once garbled, keep draining so that the writer does not block, store nothing.
                pending.extend(chunk)
            while len(pending) >= 8:
                size = int.from_bytes(pending[:8], 'big')
                if frame_bytes and size > frame_bytes:
                    garbled = True
                    pending.clear()
                    break
                if len(pending) < 8 + size:
                    break
                body = bytes(pending[8:8 + size])
                del pending[:8 + size]
            if time.monotonic() > until:
                return
            wait = 0
    deadline = started + timeout + 1.5  # Before the host's own deadline (timeout + 3 s).
    killed = False
    while True:
        if closed:
            time.sleep(0.01)  # The code closed the pipe and still runs: wait for it without spinning.
        else:
            receive(0.01, deadline)  # Read while the child writes: a full pipe would block it.
        pid, status_code = os.waitpid(child, os.WNOHANG)
        if pid:
            break
        if not killed and time.monotonic() > deadline:
            os.kill(child, signal.SIGKILL)  # Code that ignored the alarm (a long C call).
            killed = True
    # What the child wrote before it ended is in the pipe; a process it forked may still write there.
    receive(0, max(deadline, time.monotonic()))
    elapsed = time.monotonic() - started
    if body is None:
        body = json.dumps(stopped_result(status_code, timeout, elapsed, limits, streams, killed),
                          ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
    protocol.write(f'<<<SQH-RESULT {nonce}>>>\n'.encode() + body + f'\n<<<SQH-END {nonce}>>>\n'.encode())
    protocol.flush()
    os._exit(0)


if __name__ == '__main__':
    main()
