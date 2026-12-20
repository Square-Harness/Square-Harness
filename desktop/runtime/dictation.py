# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Offline dictation for the desktop app.

One engine, Parakeet TDT 0.6B V3 through ONNX Runtime, from model files checked
by size and SHA-256. The launcher sends one JSON request per line on stdin and
reads one JSON reply per line. Audio stays in memory and is never written.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import ssl
import sys
import tempfile
import urllib.request

NAME = 'Parakeet TDT 0.6B V3'
REPO = 'istupakov/parakeet-tdt-0.6b-v3-onnx'
REVISION = '2b137ccbd5ba5421c1e1391a227af0ab94a9beb5'
FILES = {
    'config.json': (221, 'eaab520009b972fb278a2ecdadb80661031aac7d14cda8b23b6a89eefe1ddd1c'),
    'decoder_joint-model.int8.onnx': (23543873, 'd72f8bc415771d70a03ce0bc5cb4d585ea1affb38d6c8177b44552915e5863b6'),
    'encoder-model.int8.onnx': (636386400, 'e8d4ad9e39f32d3fa75d7b688bd125fb9e4e471f84ef633254d8407982c80642'),
    'nemo128.onnx': (138778, '52a876971ab68a567d3654ae5790234601146ca2808381204e00fdc5b99a3c07'),
    'vocab.txt': (93939, 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d'),
}
SIZE = sum(size for size, _ in FILES.values())
FOLDER = REPO.split('/')[1]
RATE = 16000  # the sample rate the model was trained on


def complete(folder):
    """Every model file is there with its published size. The digests are checked on loading."""
    return all((folder / name).is_file() and (folder / name).stat().st_size == size
               for name, (size, _) in FILES.items())


def stamp(folder):
    return [[name, (folder / name).stat().st_mtime_ns] for name in FILES]


def verify(folder):
    for name, (size, digest) in FILES.items():
        with (folder / name).open('rb') as stream:
            if os.fstat(stream.fileno()).st_size != size or hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
                raise ValueError(f'{folder / name} is not a file of {NAME}.')


def discard(folder):
    """Remove the model's own files from `folder`, then the folder if nothing else is left. Never anything
    else: a wrong path in the settings cannot cost the user a file."""
    for name in FILES:
        (folder / name).unlink(missing_ok=True)
    try:
        folder.rmdir()
    except OSError:
        pass


class Worker:
    def __init__(self, root):
        self.root = root
        self.file = root / 'settings.json'
        self.loaded = self.model = self.stream = None
        self.frames = []

    def settings(self):
        """A damaged settings file counts as no settings, so the user can choose again."""
        try:
            data = json.loads(self.file.read_text())
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def path(self, key):
        value = self.settings().get(key)
        return Path(value) if isinstance(value, str) and value else None

    def save(self, **change):
        self.root.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile('w', dir=self.root, delete=False) as out:
            json.dump(self.settings() | change, out)
        os.replace(out.name, self.file)

    def target(self):
        return (self.path('folder') or self.root) / FOLDER

    def install(self, target):
        """Download into a new hidden folder beside the target, check it, then rename it. That folder is
        recorded first, so a download stopped midway (cancel, quit) is removed by the next attempt. Only a
        folder this worker created and recorded is ever removed."""
        import certifi
        if target.exists():
            raise ValueError(f'{target} already exists. Use it, or choose another folder.')
        left = self.path('partial')
        if left and left.name.startswith(f'.{FOLDER}.'):  # a folder named as mkdtemp names ours
            discard(left)
        target.parent.mkdir(parents=True, exist_ok=True)
        partial = Path(tempfile.mkdtemp(prefix=f'.{target.name}.', dir=target.parent))
        self.save(partial=str(partial))
        try:
            if shutil.disk_usage(partial).free < SIZE:
                raise ValueError(f'Not enough free space in {target.parent}.')
            context = ssl.create_default_context(cafile=certifi.where())
            for name, (size, _) in FILES.items():
                url = f'https://huggingface.co/{REPO}/resolve/{REVISION}/{name}'
                with urllib.request.urlopen(url, context=context) as response, (partial / name).open('xb') as out:
                    while chunk := response.read(1 << 20):
                        if out.tell() + len(chunk) > size:
                            raise ValueError(f'{name} is larger than published.')
                        out.write(chunk)
            try:
                verify(partial)
            except ValueError:
                raise ValueError('The download does not match the published model. Try again.') from None
            partial.rename(target)
        except BaseException:
            discard(partial)
            raise
        finally:
            self.save(partial='')
        self.save(installed=str(target))

    def owned(self, folder):
        """Square installed this copy: its download finished here and was recorded. Without that record,
        even in Square's own folder (the user may have put a copy there), the files are never deleted."""
        return bool(folder) and folder == self.path('installed')

    def found(self):
        """The model in use, then Square's own copy, then the onnx-asr download cache. Never the whole disk."""
        cache = Path.home() / '.cache/huggingface/hub' / f'models--{REPO.replace("/", "--")}' / 'snapshots'
        for folder in [self.path('model'), self.target(), self.root / FOLDER, *sorted(cache.glob('*'))]:
            if folder and complete(folder):
                return folder
        return None

    def status(self):
        saved, found = self.path('model'), self.found()
        try:
            import onnx_asr, onnxruntime, sounddevice  # noqa: F401
            unavailable = ''
        except Exception as error:  # a missing wheel (Intel Mac) or system library (PortAudio on Linux)
            unavailable = str(error)
        return dict(name=NAME, size=SIZE, found=str(found or ''), target=str(self.target()),
                    configured=bool(saved and saved == found), missing=bool(saved and saved != found),
                    owned=self.owned(saved), unavailable=unavailable)

    def load(self, folder):
        if folder == self.loaded:
            return
        if not complete(folder):
            raise ValueError(f'{folder} does not contain {NAME}.')
        # Hash 660 MB only for a new folder or changed files.
        if folder != self.path('model') or self.settings().get('stamp') != stamp(folder):
            verify(folder)
        import onnx_asr
        self.model = onnx_asr.load_model('nemo-parakeet-tdt-0.6b-v3', str(folder), quantization='int8',
                                         providers=['CPUExecutionProvider'])
        self.loaded = folder
        self.save(model=str(folder), stamp=stamp(folder))

    def close_mic(self):
        if self.stream:
            self.stream.close()
            self.stream = None

    def handle(self, action, path=None):
        if action == 'status':
            return self.status()
        if action == 'destination':
            self.save(folder=path)
            return self.status()
        if action in ('cancel', 'forget'):
            self.close_mic()
            self.frames = []
            if action == 'forget':
                self.save(model='', stamp=None)
                self.loaded = self.model = None
            return self.status()
        if action == 'delete':
            # Only a copy Square installed, and only its own files: anything added there stays.
            folder = self.path('model')
            if not self.owned(folder):
                raise ValueError('Square Harness did not install this model, so it leaves its files in place.')
            self.close_mic()
            self.loaded = self.model = None
            discard(folder)
            self.save(model='', stamp=None, installed='')
            return self.status()
        if action in ('use', 'install', 'folder'):
            if action == 'install':
                self.install(self.target())
            folder = Path(path) if action == 'folder' else self.found()
            if not folder:
                raise ValueError(f'{NAME} was not found. Install it or choose its folder.')
            self.load(folder)
            return dict(ready=True, name=NAME, path=str(folder))
        if action == 'record' and self.model and not self.stream:
            import sounddevice
            self.frames = []
            stream = sounddevice.InputStream(samplerate=RATE, channels=1, dtype='float32',
                                             callback=lambda data, *_: self.frames.append(data[:, 0].copy()))
            try:
                stream.start()
            except BaseException:
                stream.close()
                raise
            self.stream = stream
            return {}
        if action == 'stop' and self.stream:
            self.close_mic()
            import numpy
            audio, self.frames = numpy.concatenate(self.frames) if self.frames else None, []
            return dict(text=self.model.recognize(audio, sample_rate=RATE).strip() if audio is not None else '')
        raise ValueError('This dictation step is not available now.')


if __name__ == '__main__':
    # Replies go to a private copy of stdout. Anything a library prints lands on stderr instead
    # and cannot be read by the launcher as a reply.
    replies = os.fdopen(os.dup(1), 'w')
    os.dup2(2, 1)
    worker = Worker(Path(sys.argv[1]))
    try:
        for line in sys.stdin:
            try:
                reply = worker.handle(**json.loads(line))
            except Exception as error:
                reply = dict(error=str(error) or type(error).__name__)
            print(json.dumps(reply), file=replies, flush=True)
    finally:
        worker.close_mic()
