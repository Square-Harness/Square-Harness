# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Offline dictation for the desktop app.

Nemotron 3.5 ASR Streaming 0.6B through sherpa-onnx writes the text while the
user speaks; Parakeet TDT 0.6B V3 through onnx-asr, which transcribes at the
stop, stays available as a second engine (`"engine": "parakeet"` in the
settings file) without a place in the interface. Model files are checked by
size and SHA-256. The launcher sends one JSON request per line on stdin and
reads one JSON reply per line. Audio stays in memory and is never written.
"""
import hashlib
import json
import os
from pathlib import Path
import queue
import shutil
import ssl
import sys
import tempfile
import threading
import urllib.request

RATE = 16000  # the sample rate both models were trained on


class Model:
    """A published model: files pinned to one revision, each with its size and SHA-256."""
    def __init__(self, key, name, repo, revision, files, credit, needs):
        self.key, self.name, self.repo, self.revision, self.files = key, name, repo, revision, files
        self.credit, self.needs = credit, needs
        self.size = sum(size for size, _ in files.values())
        self.folder = repo.split('/')[1]

    def complete(self, folder):
        """Every model file is there with its published size. The digests are checked on loading."""
        return all((folder / name).is_file() and (folder / name).stat().st_size == size
                   for name, (size, _) in self.files.items())

    def stamp(self, folder):
        return [[name, (folder / name).stat().st_mtime_ns] for name in self.files]

    def verify(self, folder):
        for name, (size, digest) in self.files.items():
            with (folder / name).open('rb') as stream:
                if os.fstat(stream.fileno()).st_size != size or hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
                    raise ValueError(f'{folder / name} is not a file of {self.name}.')

    def discard(self, folder):
        """Remove the model's own files from `folder`, then the folder if nothing else is left. Never anything
        else: a wrong path in the settings cannot cost the user a file."""
        for name in self.files:
            (folder / name).unlink(missing_ok=True)
        try:
            folder.rmdir()
        except OSError:
            pass


NEMOTRON = Model(
    'nemotron', 'Nemotron 3.5 ASR Streaming 0.6B',
    'csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11',
    'ab43d895f5985b1bbab8b6eac8607fcdc05343f3', {
        'decoder.int8.onnx': (14978075, '19f9c98fc6d0a2c33a65a43b36fdb2e914c26c0aa9764be3aebc502a1e982fb0'),
        'encoder.int8.onnx': (657601403, '012e9321373af99021415e0b0eb3ec827b4be3153be6f30d9b448fe65e896e68'),
        'joiner.int8.onnx': (9504438, '4101c7c679a0bc30483794b27a059e34e79232aa2068d78d51231a22c8b0d7ce'),
        'tokens.txt': (131440, '729cc103155bafa785f9cd45746cd41cabe97eab7182fc04d594129587958f8a'),
    },
    'Nemotron 3.5 ASR Streaming 0.6B by NVIDIA, licensed OpenMDW-1.1, converted for sherpa-onnx by the k2-fsa project.',
    'sherpa_onnx')
PARAKEET = Model(
    'parakeet', 'Parakeet TDT 0.6B V3', 'istupakov/parakeet-tdt-0.6b-v3-onnx',
    '2b137ccbd5ba5421c1e1391a227af0ab94a9beb5', {
        'config.json': (221, 'eaab520009b972fb278a2ecdadb80661031aac7d14cda8b23b6a89eefe1ddd1c'),
        'decoder_joint-model.int8.onnx': (23543873, 'd72f8bc415771d70a03ce0bc5cb4d585ea1affb38d6c8177b44552915e5863b6'),
        'encoder-model.int8.onnx': (636386400, 'e8d4ad9e39f32d3fa75d7b688bd125fb9e4e471f84ef633254d8407982c80642'),
        'nemo128.onnx': (138778, '52a876971ab68a567d3654ae5790234601146ca2808381204e00fdc5b99a3c07'),
        'vocab.txt': (93939, 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d'),
    },
    'Parakeet TDT 0.6B V3 by NVIDIA, converted to ONNX by istupakov, licensed CC BY 4.0.', 'onnx_asr')
MODELS = {each.key: each for each in (NEMOTRON, PARAKEET)}


class Live:
    """One recording with Nemotron: the microphone's blocks are decoded as they come, on a thread of their own, and
    `text` is what the model has written so far. A streaming transducer only appends to it."""
    # Silence fed after the last block, as the end of a pause would: longer than the model's 560 ms chunk and its
    # lookahead, so the last words come out.
    TAIL = 1.0

    def __init__(self, recognizer):
        self.recognizer, self.text, self.error = recognizer, '', None
        self.stream = recognizer.create_stream()
        self.stream.set_option('language', 'auto')  # French, English and the other languages it knows, unannounced
        self.blocks = queue.Queue()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def feed(self, samples):
        if not self.error:  # nothing reads the blocks any more
            self.blocks.put(samples)

    def run(self):
        try:
            while (samples := self.blocks.get()) is not None:
                self.stream.accept_waveform(RATE, samples)
                while self.recognizer.is_ready(self.stream):
                    self.recognizer.decode_stream(self.stream)
                self.text = self.recognizer.get_result(self.stream).strip()
        except Exception as error:  # reported by the next `level` or by finish(): never silently cut short
            self.error = error

    def end(self):
        self.blocks.put(None)
        self.thread.join()

    def finish(self):
        import numpy
        self.feed(numpy.zeros(int(self.TAIL * RATE), dtype='float32'))
        self.end()
        if self.error:
            raise self.error
        self.stream.input_finished()
        while self.recognizer.is_ready(self.stream):
            self.recognizer.decode_stream(self.stream)
        return self.recognizer.get_result(self.stream).strip()


class Whole:
    """One recording with Parakeet: the blocks are kept, and transcribed together at the stop. No text meanwhile."""
    text = error = None

    def __init__(self, model):
        self.model, self.frames = model, []

    def feed(self, samples):
        self.frames.append(samples)

    def end(self):
        self.frames = []

    def finish(self):
        import numpy
        audio, self.frames = numpy.concatenate(self.frames) if self.frames else None, []
        return self.model.recognize(audio, sample_rate=RATE).strip() if audio is not None else ''


class Worker:
    def __init__(self, root):
        self.root = root
        try:
            engine = json.loads((root / 'settings.json').read_text()).get('engine')
        except (OSError, ValueError, AttributeError):
            engine = None
        self.spec = MODELS.get(engine, NEMOTRON)
        # Parakeet keeps the settings file it always had; another engine has its own, so that switching between
        # them never mixes up their folders.
        self.file = root / ('settings.json' if self.spec is PARAKEET else f'settings-{self.spec.key}.json')
        self.loaded = self.model = self.stream = self.session = None
        self.peak = 0.0  # the loudest block since the page last asked, for its level meter

    def hear(self, data, *_):
        """Microphone callback, on the audio thread: hand the samples on and keep the loudest block's RMS."""
        samples = data[:, 0].copy()
        session = self.session
        if session:
            session.feed(samples)
        if len(samples):
            self.peak = max(self.peak, float((samples @ samples / len(samples)) ** .5))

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
        return (self.path('folder') or self.root) / self.spec.folder

    def install(self, target):
        """Download into a new hidden folder beside the target, check it, then rename it. That folder is
        recorded first, so a download stopped midway (cancel, quit) is removed by the next attempt. Only a
        folder this worker created and recorded is ever removed."""
        import certifi
        spec = self.spec
        if any((target / name).exists() for name in spec.files) or target.exists() and not target.is_dir():
            raise ValueError(f'{target} already exists. Use it, or choose another folder.')
        left = self.path('partial')
        if left and left.name.startswith(f'.{spec.folder}.'):  # a folder named as mkdtemp names ours
            spec.discard(left)
        target.parent.mkdir(parents=True, exist_ok=True)
        partial = Path(tempfile.mkdtemp(prefix=f'.{target.name}.', dir=target.parent))
        self.save(partial=str(partial))
        try:
            if shutil.disk_usage(partial).free < spec.size:
                raise ValueError(f'Not enough free space in {target.parent}.')
            context = ssl.create_default_context(cafile=certifi.where())
            for name, (size, _) in spec.files.items():
                url = f'https://huggingface.co/{spec.repo}/resolve/{spec.revision}/{name}'
                with urllib.request.urlopen(url, context=context) as response, (partial / name).open('xb') as out:
                    while chunk := response.read(1 << 20):
                        if out.tell() + len(chunk) > size:
                            raise ValueError(f'{name} is larger than published.')
                        out.write(chunk)
            try:
                spec.verify(partial)
            except ValueError:
                raise ValueError('The download does not match the published model. Try again.') from None
            if target.exists():  # left by a deletion, with something the user or the system added
                for name in spec.files:
                    (partial / name).rename(target / name)
                partial.rmdir()
            else:
                partial.rename(target)
        except BaseException:
            spec.discard(partial)
            raise
        finally:
            self.save(partial='')
        self.save(installed=str(target))

    def owned(self, folder):
        """Square installed this copy: its download finished here and was recorded. Without that record,
        even in Square's own folder (the user may have put a copy there), the files are never deleted."""
        return bool(folder) and folder == self.path('installed')

    def found(self):
        """The model in use, then Square's own copy, then the Hugging Face download cache. Never the whole disk."""
        spec = self.spec
        cache = Path.home() / '.cache/huggingface/hub' / f'models--{spec.repo.replace("/", "--")}' / 'snapshots'
        for folder in [self.path('model'), self.target(), self.root / spec.folder, *sorted(cache.glob('*'))]:
            if folder and spec.complete(folder):
                return folder
        return None

    def status(self):
        saved, found = self.path('model'), self.found()
        try:
            __import__(self.spec.needs)
            import sounddevice  # noqa: F401
            unavailable = ''
        except Exception as error:  # a missing wheel (Intel Mac) or system library (PortAudio on Linux)
            unavailable = str(error)
        return dict(name=self.spec.name, credit=self.spec.credit, live=self.spec is not PARAKEET, size=self.spec.size,
                    found=str(found or ''), target=str(self.target()), configured=bool(saved and saved == found),
                    missing=bool(saved and saved != found), owned=self.owned(saved), unavailable=unavailable)

    def load(self, folder):
        spec = self.spec
        if folder == self.loaded:
            return
        if not spec.complete(folder):
            raise ValueError(f'{folder} does not contain {spec.name}.')
        # Hash the model's 680 MB only for a new folder or changed files.
        if folder != self.path('model') or self.settings().get('stamp') != spec.stamp(folder):
            spec.verify(folder)
        if spec is PARAKEET:
            import onnx_asr
            self.model = onnx_asr.load_model('nemo-parakeet-tdt-0.6b-v3', str(folder), quantization='int8',
                                             providers=['CPUExecutionProvider'])
        else:
            import sherpa_onnx
            self.model = sherpa_onnx.OnlineRecognizer.from_transducer(
                tokens=str(folder / 'tokens.txt'), encoder=str(folder / 'encoder.int8.onnx'),
                decoder=str(folder / 'decoder.int8.onnx'), joiner=str(folder / 'joiner.int8.onnx'),
                # Half the cores: it keeps well ahead of speech (a tenth of real time on four) and leaves the rest
                # to the app.
                num_threads=max(1, (os.cpu_count() or 2) // 2), sample_rate=RATE, decoding_method='greedy_search')
        self.loaded = folder
        self.save(model=str(folder), stamp=spec.stamp(folder))

    def close_mic(self):
        """Close the microphone and drop the recording, if any."""
        if self.stream:
            self.stream.close()
            self.stream = None
        session, self.session = self.session, None
        if session:
            session.end()

    def handle(self, action, path=None):
        if action == 'status':
            return self.status()
        if action == 'destination':
            self.save(folder=path)
            return self.status()
        if action in ('cancel', 'forget'):
            self.close_mic()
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
            self.spec.discard(folder)
            self.save(model='', stamp=None, installed='')
            return self.status()
        if action in ('use', 'install', 'folder'):
            if action == 'install':
                self.install(self.target())
            folder = Path(path) if action == 'folder' else self.found()
            if not folder:
                raise ValueError(f'{self.spec.name} was not found. Install it or choose its folder.')
            self.load(folder)
            return dict(ready=True, name=self.spec.name, path=str(folder))
        if action == 'record' and self.model and not self.stream:
            import sounddevice
            self.peak = 0.0
            self.session = Whole(self.model) if self.spec is PARAKEET else Live(self.model)
            stream = sounddevice.InputStream(samplerate=RATE, channels=1, dtype='float32', callback=self.hear)
            try:
                stream.start()
            except BaseException:
                stream.close()
                self.close_mic()
                raise
            self.stream = stream
            return {}
        if action == 'level' and self.stream:
            # The volume and the text written so far, never audio.
            if self.session.error:
                raise self.session.error
            level, self.peak = self.peak, 0.0
            return dict(level=level, text=self.session.text)
        if action == 'stop' and self.stream:
            session, self.session = self.session, None
            self.stream.close()
            self.stream = None
            return dict(text=session.finish())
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
