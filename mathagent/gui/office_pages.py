# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Convert a validated Office snapshot in a disposable local container, with no host mounts."""
from functools import lru_cache
import io
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import threading
import uuid
import warnings

from ..numerics.executor import _reader, docker_environment
from ..office import MAX_FILE_BYTES, validate_ooxml
from . import store

IMAGE = 'square-harness/office-pages:1'
PAGE_SECONDS = 60
_slots = threading.BoundedSemaphore(2)


@lru_cache(maxsize=1)
def converter():
    """Check once per server. Never forward a private document to a remote Docker context."""
    cli = shutil.which(os.environ.get('SQUARE_DOCKER') or 'docker')
    if not cli:
        return None

    cli = (cli,)
    env = docker_environment()

    def query(*args):
        return subprocess.check_output([*cli, *args], env=env, timeout=5,
                                       stderr=subprocess.DEVNULL, text=True).strip()

    try:
        host = query('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
        if not host.startswith('unix:///'):
            return None
        # A later change of the active Docker context must not redirect a conversion.
        env.pop('DOCKER_CONTEXT', None)
        env.pop('DOCKER_HOST', None)
        cli = (*cli, '--host', host)
        image = query('image', 'inspect', '--format', '{{.Id}} {{index .Config.Labels "org.squareharness.office-pages"}}',
                      IMAGE)
        if re.fullmatch(r'sha256:[a-f0-9]{64} 1', image):
            return cli, image.split()[0], env
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def retire_cache(root):
    """Only old, content-addressed renderings in the private preview cache are disposable."""
    cache = Path(root) / '.mathagent' / 'office-pages'
    if cache.parent.is_symlink() or not cache.is_dir():
        return
    try:
        folder = os.open(cache, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for name in os.listdir(folder):
                if (re.fullmatch(r'[0-9a-f]{64}\.pdf', name)
                        and stat.S_ISREG(os.stat(name, dir_fd=folder, follow_symlinks=False).st_mode)):
                    os.unlink(name, dir_fd=folder)
        finally:
            os.close(folder)
    except OSError:
        warnings.warn('Some previously cached Office previews could not be removed.', RuntimeWarning)


def render(suffix, data):
    if not _slots.acquire(blocking=False):
        raise ValueError('Office previews are busy. Try again shortly or use Text or Table.')
    try:
        validate_ooxml(io.BytesIO(data), suffix, rendering=True)
        command = converter()
        if not command:
            raise store.NotFound('Isolated Office rendering is unavailable. Use Text or Table, or download the file.')
        return _convert(*command, suffix, data)
    finally:
        _slots.release()


def _convert(cli, image, env, suffix, data):
    name = 'sqh-office-' + uuid.uuid4().hex
    # Keep the document, profile and output in private RAM. Disable Docker's automatic proxy variables.
    proxies = ('HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY')
    command = [*cli, 'run', '--rm', '--init', '-i', '--name', name, '--pull', 'never', '--network', 'none',
               '--user', '10001:10001', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
               '--memory', '1g', '--memory-swap', '1g', '--cpus', '1', '--pids-limit', '64', '--ulimit', 'core=0',
               '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=256m,mode=1777', '--log-driver', 'none',
               *(f'--env={key}=' for variable in proxies for key in (variable, variable.lower())),
               image, suffix[1:], str(PAGE_SECONDS)]
    pdf, overflow = bytearray(), threading.Event()
    read, write = os.pipe()
    with os.fdopen(read, 'rb') as stream:
        reader = threading.Thread(target=_reader, args=(stream, MAX_FILE_BYTES, pdf, overflow), daemon=True)
        reader.start()
        try:
            with os.fdopen(write, 'wb') as output:
                subprocess.run(command, input=data, stdout=output, stderr=subprocess.DEVNULL, env=env,
                               timeout=PAGE_SECONDS, check=True)
        except (OSError, subprocess.SubprocessError) as exc:
            # Killing the client alone leaves its server-side process tree alive.
            try:
                subprocess.run([*cli, 'rm', '--force', name], env=env, capture_output=True, timeout=10)
            except (OSError, subprocess.SubprocessError):
                pass  # The image also enforces its own deadline if the daemon stops answering.
            if isinstance(exc, subprocess.TimeoutExpired) or getattr(exc, 'returncode', None) == 124:
                raise ValueError(f'LibreOffice did not finish in {PAGE_SECONDS} seconds.') from exc
            raise ValueError('Office conversion failed. Use Text or Table, or download the file.') from exc
        finally:
            reader.join()
    if overflow.is_set():
        raise ValueError('The rendered PDF exceeds the preview size limit. Download the original file.')
    if not pdf.startswith(b'%PDF-'):
        raise ValueError('LibreOffice could not turn this file into pages.')
    return bytes(pdf)
