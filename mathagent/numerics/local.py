# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Run untrusted Python with the desktop app's sandbox helper instead of Docker.

The desktop app ships ``sqh-sandbox`` (``desktop/sandbox``): on Linux it confines a process with
Landlock and seccomp, on macOS with Seatbelt, and it accounts for the whole job's memory,
processes and disk. Under that helper, ``local_runner.py`` adapts the Docker image's runner to
the private scratch directory. The experiment protocol, policies, admission, artifact checks
and experiment records are shared with Docker.

Selected with ``SQUARE_NUMERICS_BACKEND=local`` (the desktop launcher sets it) or
``--python-backend local``; the helper is ``SQUARE_SANDBOX_HELPER``, the folder for scratch runs
and the Matplotlib font cache ``SQUARE_SANDBOX_ROOT`` (default: the user's cache folder). When
the helper is missing or this computer cannot confine a process, the sandbox is unavailable:
nothing ever runs unconfined.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import site
import subprocess
import sys
import threading
import time
import uuid

from .admission import slot as numerical_slot, AdmissionUnavailable
from .executor import (DEFAULT_CONCURRENCY, GRACE_SECONDS, STARTUP_SECONDS, ExperimentResult, SandboxAdmissionUnavailable,
                       SandboxExecutor, SandboxUnavailable, _acquire, _reader)

HELPER_ENV = 'SQUARE_SANDBOX_HELPER'
ROOT_ENV = 'SQUARE_SANDBOX_ROOT'
RUNNER = Path(__file__).resolve().parent / 'docker' / 'runner.py'
LOCAL_RUNNER = Path(__file__).resolve().with_name('local_runner.py')
UNAVAILABLE = 78
VERDICT = 'sqh-sandbox: '
PROBE_SECONDS = 30
# Python reads these at start: the template run measures them once.
VERSIONS = ('numpy', 'scipy', 'sympy', 'mpmath', 'matplotlib', 'PIL', 'pandas', 'sklearn', 'networkx', 'skfem')


def default_root():
    if sys.platform == 'darwin':
        base = Path.home() / 'Library' / 'Caches'
    else:
        base = Path(os.environ.get('XDG_CACHE_HOME') or Path.home() / '.cache')
    return base / 'square-harness' / 'sandbox'


def _private(path):
    """Create the folder if needed; it must be this user's and closed to others."""
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not path.is_dir() or path.is_symlink() or info.st_uid != os.getuid():
        raise SandboxUnavailable(f'The Python sandbox folder {path} is not a private folder of this user.')
    if info.st_mode & 0o077:
        path.chmod(0o700)
    return path


def _remove_tree(path):
    """Delete a run folder whatever the experiment left in it (shutil.rmtree recurses, so a
    tree a few hundred folders deep raises RecursionError; rm -rf does not)."""
    try:
        shutil.rmtree(path, ignore_errors=True)
    except Exception:
        pass
    if os.path.lexists(path):
        try:
            subprocess.run(['rm', '-rf', '--', str(path)], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120,
                           env={'PATH': os.defpath})
        except (OSError, subprocess.TimeoutExpired):
            pass


def _locked(lock_path):
    """True when a run holds this lock (its process is alive)."""
    try:
        with open(lock_path, 'a') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return False
    except BlockingIOError:
        return True
    except OSError:
        return True


class LocalExecutor(SandboxExecutor):
    """The desktop backend; one instance per process, safe across threads."""

    backend = 'local'
    what = 'The sandbox'
    removed = 'the sandboxed run was stopped'
    failed = 'The sandbox helper could not run the experiment.'

    def __init__(self, helper=None, python=None, root=None, startup_seconds=STARTUP_SECONDS,
                 concurrency=DEFAULT_CONCURRENCY):
        if type(concurrency) is not int or not 1 <= concurrency <= 8:
            raise ValueError('Sandbox concurrency must be an integer from 1 to 8')
        self.helper = helper or os.environ.get(HELPER_ENV) or ''
        self.python = python or sys.executable
        self.root = Path(root or os.environ.get(ROOT_ENV) or default_root())
        self.startup_seconds = startup_seconds
        self.concurrency = concurrency
        self.image = 'local'
        self.owner = uuid.uuid4().hex[:12]
        self.template = None
        self._info = None
        self._lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(concurrency)
        self._mine = set()

    def _reads(self):
        """What the confined interpreter may read: its own installation and the runner."""
        paths = {sys.prefix, sys.base_prefix, sys.exec_prefix, str(RUNNER), str(LOCAL_RUNNER),
                 str(Path(self.python).resolve().parent.parent)}
        try:
            paths.update(site.getsitepackages())
        except AttributeError:
            pass
        if self.template:
            paths.add(str(self.template))
        reads = []
        for path in sorted(paths):
            if path and os.path.isabs(path) and os.path.exists(path):
                reads += ['--read', path]
        return reads

    def _helper(self):
        helper = self.helper
        if not helper:
            raise SandboxUnavailable('The Python Lab sandbox helper is not configured (SQUARE_SANDBOX_HELPER). '
                                     'The desktop app sets it; reinstall the app if Python Lab says this there.')
        if not (os.path.isabs(helper) and os.path.isfile(helper) and os.access(helper, os.X_OK)):
            raise SandboxUnavailable(f'The Python Lab sandbox helper is missing ({helper}). Reinstall the desktop app.')
        return helper

    def probe(self, refresh=False, *, cancel=None):
        """Check the helper and the confinement on this computer once; return facts or raise SandboxUnavailable."""
        with _acquire(self._lock, cancel):
            if self._info is None or refresh:
                self._info = None
                try:
                    self._info = self._probe()
                except OSError as exc:
                    raise SandboxUnavailable(f'The Python Lab sandbox could not start: {exc}') from None
            return dict(self._info)

    def _probe(self):
        helper = self._helper()
        root = _private(self.root)
        _private(root / 'runs')
        self.reap_stale()
        scratch = root / 'probe'
        _remove_tree(scratch)
        _private(scratch)
        try:
            done = subprocess.run([helper, 'probe', '--scratch', str(scratch), *self._reads()],
                                  capture_output=True, timeout=PROBE_SECONDS, stdin=subprocess.DEVNULL,
                                  env={'PATH': os.defpath})
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise SandboxUnavailable(f'The Python Lab sandbox helper did not answer: {exc}') from None
        finally:
            _remove_tree(scratch)
        try:
            report = json.loads(done.stdout.decode('utf-8', 'replace') or 'null')
        except ValueError:
            report = None
        if done.returncode or not isinstance(report, dict) or report.get('ok') is not True:
            reason = (report or {}).get('reason') if isinstance(report, dict) else None
            reason = reason or done.stderr.decode('utf-8', 'replace').strip()[-500:] or f'exit status {done.returncode}'
            raise SandboxUnavailable(f'This computer cannot confine Python Lab, so it is turned off: {reason}')
        packages = self._prepare_template(helper)
        digest = hashlib.sha256(RUNNER.read_bytes())
        digest.update(LOCAL_RUNNER.read_bytes())
        digest.update(json.dumps(packages, sort_keys=True).encode())
        return {'backend': 'local', 'image': 'local', 'helper': helper, 'python': platform.python_version(),
                'packages': packages, 'content': digest.hexdigest(), 'concurrency': self.concurrency,
                'system': report.get('system'), 'architecture': report.get('architecture'),
                'kernel': report.get('kernel') or report.get('macos'),
                'landlock_abi': report.get('landlock_abi'), 'signals_scoped': report.get('signals_scoped'), 'signals_by': report.get('signals_by'),
                'checks': report.get('checks')}

    def _prepare_template(self, helper):
        """Build the Matplotlib font cache once (a run then starts in a fraction of a second) and read
        the numerical packages' versions, under the sandbox itself."""
        key = hashlib.sha256(f'{sys.version}|{self.python}|{VERSIONS}'.encode()).hexdigest()[:16]
        template = self.root / f'mplconfig-{key}'
        versions_file = self.root / f'versions-{key}.json'
        if template.is_dir() and versions_file.is_file():
            self.template = template
            try:
                return json.loads(versions_file.read_text(encoding='utf-8'))
            except ValueError:
                pass
        name = f'template-{uuid.uuid4().hex[:12]}'
        lock = self._hold(name)
        scratch = _private(self.root / 'runs' / name)
        code = ('import importlib, json, os\n'
                "os.environ['MPLCONFIGDIR'] = os.path.join(os.getcwd(), 'mpl')\n"
                'versions = {}\n'
                f'for name in {VERSIONS!r}:\n'
                '    try:\n'
                "        versions[name] = getattr(importlib.import_module(name), '__version__', '')\n"
                '    except Exception:\n'
                '        versions[name] = None\n'
                'import matplotlib\n'
                "matplotlib.use('Agg')\n"
                'import matplotlib.pyplot as plt\n'
                'plt.figure()\n'
                'print(json.dumps(versions))\n')
        try:
            done = subprocess.run([helper, 'run', '--scratch', str(scratch), *self._reads(), '--memory-mb', '2048',
                                   '--wall-seconds', '120', '--', self.python, '-I', '-B', '-c', code],
                                  capture_output=True, timeout=150, stdin=subprocess.DEVNULL, env={'PATH': os.defpath})
            versions = json.loads(done.stdout.decode('utf-8', 'replace').strip().splitlines()[-1])
            built = scratch / 'mpl'
            if done.returncode == 0 and built.is_dir():
                staged = self.root / f'.mplconfig-{uuid.uuid4().hex[:12]}'
                shutil.move(str(built), staged)
                try:
                    staged.rename(template)
                except OSError:  # Another instance finished first.
                    _remove_tree(staged)
                versions_file.write_text(json.dumps(versions), encoding='utf-8')
                self.template = template
            return versions
        except (OSError, subprocess.TimeoutExpired, ValueError, IndexError):
            return {}  # Runs still work, only slower to start (Matplotlib builds its cache each time).
        finally:
            self._release(name, lock)

    def _hold(self, name):
        """Mark a run folder as live for every instance (released by _release)."""
        lock = open(_private(self.root / 'runs') / f'{name}.lock', 'a')
        fcntl.flock(lock, fcntl.LOCK_EX)
        self._mine.add(name)
        return lock

    def _release(self, name, lock):
        runs = self.root / 'runs'
        _remove_tree(runs / name)
        self._mine.discard(name)
        try:
            os.unlink(runs / f'{name}.lock')
        except OSError:
            pass
        lock.close()

    def _execute(self, code, limits, *, seed=None, parameters=None, cancel=None):
        try:
            with _acquire(self._slots, cancel), numerical_slot(cancel):
                return self._run_local(code, limits, seed=seed, parameters=parameters, cancel=cancel)
        except AdmissionUnavailable as exc:
            raise SandboxAdmissionUnavailable(str(exc)) from None

    def command(self, scratch, limits):
        """The fixed helper argument array for one run."""
        helper = self._helper()
        cpu = int(((limits.timeout_seconds + self.startup_seconds) * max(1.0, limits.cpus)) // 1) + 10
        wall = limits.timeout_seconds + self.startup_seconds + GRACE_SECONDS + 5
        runner = ['-I', '-B', str(LOCAL_RUNNER)]
        if self.template:
            runner += ['--mpl-template', str(self.template)]
        return [helper, 'run', '--scratch', str(scratch), *self._reads(),
                '--memory-mb', str(limits.memory_mb), '--processes', str(limits.pids),
                '--disk-mb', str(limits.tmpfs_mb), '--cpus', f'{limits.cpus:g}', '--cpu-seconds', str(cpu),
                '--wall-seconds', f'{wall:g}', '--', self.python, *runner]

    @staticmethod
    def _stop(proc):
        """Ask the helper to remove its job, then make sure nothing of the group is left."""
        if proc.poll() is None:
            try:
                proc.send_signal(signal.SIGTERM)
                proc.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                pass
        LocalExecutor._clear_group(proc.pid)

    @staticmethod
    def _clear_group(pgid):
        """Kill the run's process group until it is empty. The helper normally leaves nothing,
        but if it was itself stopped, processes of the job may remain (on Linux they cannot
        leave the group)."""
        for _ in range(100):
            try:
                os.killpg(pgid, signal.SIGKILL)
            except ProcessLookupError:
                return
            except PermissionError:
                return
            time.sleep(0.02)

    def _run_local(self, code, limits, *, seed, parameters, cancel):
        nonce = uuid.uuid4().hex
        name = f'sqh-py-{uuid.uuid4().hex[:16]}'
        request, cap = self._request(code, nonce, limits, seed, parameters)
        lock = self._hold(name)
        scratch = self.root / 'runs' / name
        marker = f'<<<SQH-START {nonce}>>>'.encode()
        out, err = bytearray(), bytearray()
        overflow, started = threading.Event(), threading.Event()
        t0 = time.monotonic()
        begin = outcome = proc = None
        try:
            _private(scratch)
            proc = subprocess.Popen(self.command(scratch, limits), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, env={'PATH': os.defpath}, start_new_session=True)
            readers = [threading.Thread(target=_reader, args=(proc.stdout, cap, out, overflow, marker, started), daemon=True),
                       threading.Thread(target=_reader, args=(proc.stderr, 65536, err, threading.Event()), daemon=True)]
            for reader in readers:
                reader.start()

            def feed():
                try:
                    proc.stdin.write(request)
                    proc.stdin.close()
                except (OSError, ValueError):
                    pass
            threading.Thread(target=feed, daemon=True).start()
            while proc.poll() is None:
                now = time.monotonic()
                if begin is None and started.is_set():
                    begin = now
                if cancel is not None and cancel.is_set():
                    outcome = 'cancelled'
                elif overflow.is_set():
                    outcome = 'output_limit'
                elif begin is None and now - t0 > self.startup_seconds:
                    outcome = 'startup'
                elif begin is not None and now - begin > limits.timeout_seconds + GRACE_SECONDS:
                    outcome = 'timeout'
                if outcome:
                    self._stop(proc)
                    break
                time.sleep(0.02)
            try:
                proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self._stop(proc)
                proc.wait(timeout=10)
            for reader in readers:
                reader.join(timeout=5)
        finally:
            if proc is not None:
                if proc.poll() is None or outcome is not None:  # Exceptions, Ctrl+C: nothing may keep running.
                    self._stop(proc)
                    try:
                        proc.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        pass
                self._clear_group(proc.pid)  # Even after a normal end: no process of the job outlives it.
                for pipe in (proc.stdin, proc.stdout, proc.stderr):
                    try:
                        pipe.close()
                    except (OSError, ValueError):
                        pass
            self._release(name, lock)
        end = time.monotonic()
        stopped, unavailable, other = None, None, []
        for line in bytes(err).decode('utf-8', 'replace').splitlines():
            if line.startswith(VERDICT + 'unavailable:'):
                unavailable = line[len(VERDICT + 'unavailable:'):].strip()
            elif line.startswith(VERDICT + '{'):
                try:
                    stopped = stopped or json.loads(line[len(VERDICT):])
                except ValueError:
                    other.append(line)
            else:
                other.append(line)
        if proc.returncode == UNAVAILABLE and unavailable is not None:
            self._info = None  # Check the computer again before the next run.
            result = ExperimentResult('sandbox_error', exit_code=proc.returncode,
                                      message=f'The Python Lab sandbox could not confine this run: {unavailable}')
        else:
            result = self._result(bytes(out), '\n'.join(other).encode(), nonce, proc.returncode, outcome, limits,
                                  None if begin is None else end - begin)
            if outcome is None:
                self._apply_verdict(result, stopped, limits)
        result.container = name
        result.wall_seconds = round(end - t0, 3)
        if begin is not None and not result.elapsed_seconds:
            result.elapsed_seconds = round(end - begin, 3)
        return result

    @staticmethod
    def _apply_verdict(result, stopped, limits):
        """Name the limit the helper enforced, as Docker's own limits would be named."""
        kind = (stopped or {}).get('stopped')
        if kind == 'memory' or (result.status == 'error' and (result.error or {}).get('type') == 'MemoryError'
                                and kind is None):
            result.status = 'memory'
            result.error = result.error or {'type': 'MemoryError', 'traceback': '', 'message': ''}
            result.error['message'] = f'Stopped at the {limits.memory_mb} MB memory limit'
            if not result.message:
                result.message = f'Stopped at the {limits.memory_mb} MB memory limit; what it printed before is kept.'
        elif kind == 'processes' and result.status in ('memory', 'error', 'ok'):
            result.status = 'error'
            result.error = {'type': 'ProcessLimit', 'traceback': '',
                            'message': f'The run started more than {limits.pids} processes and was stopped'}
            result.message = f'Stopped: more than {limits.pids} processes at once.'
        elif kind == 'disk' and result.status in ('memory', 'error', 'ok'):
            result.status = 'error'
            result.error = {'type': 'DiskLimit', 'traceback': '',
                            'message': f'The run wrote more than {limits.tmpfs_mb} MB of files and was stopped'}
            result.message = f'Stopped: more than {limits.tmpfs_mb} MB of files written.'
        elif kind == 'deadline':
            result.status = 'timeout'
            result.message = 'Killed at the time limit; output was lost.'

    def remove(self, name):
        """Delete one run folder left behind (quiet when it is already gone or still running)."""
        runs = self.root / 'runs'
        if not name.startswith(('sqh-py-', 'template-')) or '/' in name or name in self._mine:
            return
        if _locked(runs / f'{name}.lock'):
            return
        _remove_tree(runs / name)
        try:
            os.unlink(runs / f'{name}.lock')
        except OSError:
            pass

    def reap_stale(self):
        for name in self.leftovers(mine=False):
            self.remove(name)

    def leftovers(self, mine=True):
        """Run folders that can be removed: this executor's own (none outlive a run), or, with
        mine=False, those whose run is no longer alive (another instance's live run is never listed)."""
        runs = self.root / 'runs'
        if mine or not runs.is_dir():
            return []
        names = []
        for entry in runs.iterdir():
            if entry.is_dir() and entry.name.startswith(('sqh-py-', 'template-')) and entry.name not in self._mine:
                if not _locked(runs / f'{entry.name}.lock'):
                    names.append(entry.name)
        return names
