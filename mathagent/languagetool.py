# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""LanguageTool, the grammar and spelling engine of the typo check, run as a separate local program.

LanguageTool (languagetool.org, LGPL-2.1) is never shipped with Square Harness and none of its code or rules is copied
here: `python -m mathagent.languagetool install` downloads its pinned release once on the server, from its authors'
site, checks its SHA-256 and unpacks it; `python -m mathagent.languagetool doctor` says what the typo check will use.
A typo check starts LanguageTool's HTTP server on 127.0.0.1 when it first needs it (Java 17 or later), sends it the
text of the paper, and the server stops after IDLE_SECONDS without a request. Without Java or LanguageTool the typo
check still runs, and its report says what was not checked and how to install it, as the Python sandbox does.
"""

import atexit
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile

VERSION = '6.6'
URL = f'https://languagetool.org/download/LanguageTool-{VERSION}.zip'
SHA256 = '53600506b399bb5ffe1e4c8dec794fd378212f14aaf38ccef9b6f89314d11631'
UNPACKED_LIMIT = 700_000_000  # bytes once unpacked (405 MB for 6.6)
JAVA_MIN = 17
IDLE_SECONDS = 600
START_SECONDS = 180
HEAP = '-Xmx1500m'
CHUNK = 20000  # characters per request, cut at a paragraph

# The language LanguageTool checks for a language code: spelling needs a variant for some languages. A word is unknown
# only when every variant misses it (VARIANTS: the others), as with British and American English.
ENGINE_LANGUAGE = {'en': 'en-US', 'de': 'de-DE', 'pt': 'pt-PT', 'ca': 'ca-ES', 'nl': 'nl-NL'}
VARIANTS = {'en': ('en-GB',), 'de': ('de-AT', 'de-CH'), 'pt': ('pt-BR',)}
# What LanguageTool leaves out, for every language ('*') and for one language: style and typography are matters of
# taste, and the text it reads has "X" for each formula and "1" for each reference. Each language's entries are the
# rules measured to misfire on mathematics written in it (papers checked in Dec 2026); a rule of one language is never
# switched off for another.
DISABLED = {
    '*': {'categories': ('STYLE', 'REDUNDANCY', 'TYPOGRAPHY', 'PLAIN_ENGLISH', 'WIKIPEDIA', 'GENDER_NEUTRALITY',
                         'REPETITIONS_STYLE', 'CREATIVE_WRITING', 'TEXT_ANALYSIS', 'COLLOQUIALISMS', 'REGIONALISMS'),
          'rules': ('WHITESPACE_RULE', 'COMMA_PARENTHESIS_WHITESPACE', 'SENTENCE_WHITESPACE', 'DOUBLE_PUNCTUATION',
                    'PUNCTUATION_PARAGRAPH_END', 'UNPAIRED_BRACKETS', 'DASH_RULE', 'TOO_LONG_SENTENCE',
                    'TOO_LONG_PARAGRAPH', 'ARROWS', 'MULTIPLICATION_SIGN', 'PLUS_MINUS')},
    # "the space X" read as SpaceX; "such that (1) holds" as a plural; formulas all read "X" repeat; "a largest
    # eigenvalue" states that one exists; quotes and a/an before a formula are the typo check's own rules.
    'en': {'categories': (), 'rules': ('EN_UNPAIRED_BRACKETS', 'EN_UNPAIRED_QUOTES', 'EN_QUOTES', 'EN_A_VS_AN',
                                       'ENGLISH_WORD_REPEAT_BEGINNING_RULE', 'APOS_TYP', 'SPACEX', 'ONE_PLURAL',
                                       'PHRASE_REPETITION', 'THE_SUPERLATIVE')},
    # LaTeX's -- is a dash and babel puts the space before ; : ! ? itself.
    'fr': {'categories': ('CAT_TYPOGRAPHIE',), 'rules': ('FRENCH_WHITESPACE', 'FR_SPLIT_WORDS_HYPHEN', 'TIRET')},
    # Recommended spellings ("Potenzial", "sodass") of words whose other spelling is correct too.
    'de': {'categories': ('EMPFOHLENE_RECHTSCHREIBUNG',), 'rules': ()},
}


def disabled(language):
    """(categories, rules) left out for a language code ('en-US' counts as 'en')."""
    code = language.split('-')[0]
    own = DISABLED.get(code, {'categories': (), 'rules': ()})
    return DISABLED['*']['categories'] + own['categories'], DISABLED['*']['rules'] + own['rules']


class Unavailable(RuntimeError):
    """LanguageTool cannot run on this server; the message says why and how to fix it."""


def home():
    """Where LanguageTool is installed: SQUARE_LANGUAGETOOL_HOME, else the user's data directory."""
    explicit = os.environ.get('SQUARE_LANGUAGETOOL_HOME')
    if explicit:
        return Path(explicit).expanduser()
    data = os.environ.get('XDG_DATA_HOME') or os.path.join(os.path.expanduser('~'), '.local', 'share')
    return Path(data) / 'square-harness' / 'languagetool'


def directory():
    return home() / f'LanguageTool-{VERSION}'


def java():
    """(path, major version) of the Java that would run LanguageTool: JAVA_HOME's, else the one on PATH."""
    candidate = Path(os.environ['JAVA_HOME']) / 'bin' / 'java' if os.environ.get('JAVA_HOME') else None
    path = str(candidate) if candidate and candidate.is_file() else shutil.which('java')
    if not path:
        return None, None
    try:
        text = subprocess.run([path, '-version'], capture_output=True, text=True, timeout=30).stderr
    except (OSError, subprocess.SubprocessError):
        return path, None
    m = re.search(r'version "(\d+)(?:\.(\d+))?', text)
    if not m:
        return path, None
    major = int(m.group(1))
    return path, int(m.group(2)) if major == 1 and m.group(2) else major


INSTALL = 'python -m mathagent.languagetool install'


SWITCH = 'SQUARE_LANGUAGETOOL'  # "on" (or the interface's --languagetool) lets the typo check use LanguageTool


def enabled():
    """Whether the server lets the typo check use LanguageTool. Off by default, even where it is installed: one
    LanguageTool holds 0.6 to 0.8 GiB of memory for each running interface that uses it (measured Dec 2026), and on a
    benchmark of 36 typo checks the model's readings found 396 of the 397 seeded slips without it. A user who installs
    it on their own machine switches it on with --languagetool."""
    return os.environ.get(SWITCH, '').strip().lower() in ('1', 'on', 'true', 'yes')


def unavailable():
    """Why LanguageTool cannot run here, or '' when it can."""
    if not (directory() / 'languagetool-server.jar').is_file():
        return f'LanguageTool is not installed on this server: `{INSTALL}` installs it.'
    path, major = java()
    if not path:
        return f'LanguageTool needs Java {JAVA_MIN} or later, and this server has no Java.'
    if major is None or major < JAVA_MIN:
        return f'LanguageTool needs Java {JAVA_MIN} or later; this server has Java {major or "of an unknown version"}.'
    return ''


# -- installation -----------------------------------------------------------------------------------------------------

def _download(url, target, say):
    request = urllib.request.Request(url, headers={'User-Agent': 'square-harness-installer'})
    with urllib.request.urlopen(request, timeout=60) as response, open(target, 'wb') as out:
        total, done, shown = int(response.headers.get('Content-Length') or 0), 0, 0
        while chunk := response.read(1 << 20):
            out.write(chunk)
            done += len(chunk)
            if total and done * 10 // total > shown:
                shown = done * 10 // total
                say(f'  {done * 100 // total}% of {total / 1e6:.0f} MB')


def _sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        while chunk := stream.read(1 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def _unpack(archive, target):
    """Unpack the release into target: only regular files and folders under LanguageTool-<VERSION>/, no absolute
    path, no '..', no link, at most UNPACKED_LIMIT bytes."""
    prefix = f'LanguageTool-{VERSION}/'
    with zipfile.ZipFile(archive) as z:
        members = z.infolist()
        if sum(m.file_size for m in members) > UNPACKED_LIMIT:
            raise ValueError('The archive unpacks to more than expected.')
        for m in members:
            parts = m.filename.split('/')
            if (not m.filename.startswith(prefix) or m.filename.startswith('/') or '..' in parts or '\\' in m.filename
                    or ((m.external_attr >> 16) & 0o170000) not in (0, 0o100000, 0o040000)):
                raise ValueError(f'Unexpected member in the archive: {m.filename!r}')
        z.extractall(target, members)


def install(archive=None, say=print):
    """Install the pinned LanguageTool in home(): from `archive` (a downloaded LanguageTool-<VERSION>.zip) or from
    URL. The archive's SHA-256 must be SHA256. Returns the installed directory."""
    if (directory() / 'languagetool-server.jar').is_file():
        say(f'LanguageTool {VERSION} is already installed in {directory()}.')
        return directory()
    base = home()
    base.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix='.install-', dir=base))
    try:
        if archive is None:
            say(f'Downloading {URL}')
            archive = work / f'LanguageTool-{VERSION}.zip'
            _download(URL, archive, say)
        digest = _sha256(archive)
        if digest != SHA256:
            raise ValueError(f'{archive} is not the expected LanguageTool {VERSION} (SHA-256 {digest}, expected {SHA256}).')
        say('Unpacking')
        _unpack(archive, work / 'unpacked')
        (work / 'unpacked' / f'LanguageTool-{VERSION}').rename(directory())
    finally:
        shutil.rmtree(work, ignore_errors=True)
    say(f'Installed LanguageTool {VERSION} in {directory()}.')
    return directory()


# -- the local server -------------------------------------------------------------------------------------------------

_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # 127.0.0.1 never goes through a proxy


class _Server:
    """One LanguageTool HTTP server for the process, started on first use, stopped when idle and at exit."""

    def __init__(self):
        self.lock = threading.Lock()
        self.process, self.port, self.last, self.log = None, None, 0.0, None

    def url(self):
        with self.lock:
            if self.process is None or self.process.poll() is not None:
                self._start()
            self.last = time.monotonic()
            return f'http://127.0.0.1:{self.port}'

    def touch(self):
        self.last = time.monotonic()

    def _start(self):
        reason = unavailable()
        if reason:
            raise Unavailable(reason)
        path, _ = java()
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            self.port = probe.getsockname()[1]
        self.log = open(home() / 'server.log', 'ab')
        # Without --public the server only listens on this machine.
        self.process = subprocess.Popen([path, HEAP, '-cp', str(directory() / 'languagetool-server.jar'),
                                         'org.languagetool.server.HTTPServer', '--port', str(self.port)],
                                        cwd=directory(), stdin=subprocess.DEVNULL, stdout=self.log, stderr=self.log,
                                        start_new_session=True)
        deadline = time.monotonic() + START_SECONDS
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                raise Unavailable(f'LanguageTool stopped at start (exit code {self.process.returncode}); see {home() / "server.log"}.')
            try:
                with _DIRECT.open(f'http://127.0.0.1:{self.port}/v2/languages', timeout=5) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(0.5)
        else:
            self._stop()
            raise Unavailable(f'LanguageTool did not start within {START_SECONDS} s; see {home() / "server.log"}.')
        threading.Thread(target=self._watch, args=(self.process,), daemon=True, name='languagetool-idle').start()

    def _watch(self, process):
        while process.poll() is None:
            time.sleep(30)
            with self.lock:
                if process is self.process and time.monotonic() - self.last > IDLE_SECONDS:
                    self._stop()
                    return

    def _stop(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                self.process.kill()
        self.process = None
        if self.log:
            self.log.close()
            self.log = None

    def stop(self):
        with self.lock:
            self._stop()


SERVER = _Server()
atexit.register(SERVER.stop)


def _post(path, fields, timeout):
    request = urllib.request.Request(SERVER.url() + path, data=urllib.parse.urlencode(fields).encode(), method='POST')
    with _DIRECT.open(request, timeout=timeout) as response:
        value = json.load(response)
    SERVER.touch()
    return value


def languages():
    """The short codes of the languages LanguageTool checks ('en', 'fr', ...)."""
    with _DIRECT.open(SERVER.url() + '/v2/languages', timeout=60) as response:
        return sorted({item['code'] for item in json.load(response)})


def _pieces(text):
    """(offset, piece) of the text, each at most CHUNK characters and cut at a blank line when there is one."""
    start = 0
    while start < len(text):
        end = min(len(text), start + CHUNK)
        if end < len(text):
            cut = text.rfind('\n\n', start + CHUNK // 2, end)
            end = cut + 1 if cut > 0 else (text.rfind('\n', start + CHUNK // 2, end) + 1 or end)
        yield start, text[start:end]
        start = end


def check(text, language, *, spelling_only=False, timeout=300):
    """LanguageTool's matches in a text, with offsets in the text: [{offset, length, message, replacements, rule,
    category, issue}], and the language it checked ('auto' detects it). spelling_only keeps the spelling rules."""
    fields = {'language': ENGINE_LANGUAGE.get(language, language)}
    if spelling_only:
        fields.update(enabledCategories='TYPOS', enabledOnly='true')
    elif language != 'auto':
        categories, rules = disabled(language)
        fields.update(disabledCategories=','.join(categories), disabledRules=','.join(rules))
    else:  # the language is not known yet: only what every language leaves out
        fields.update(disabledCategories=','.join(DISABLED['*']['categories']), disabledRules=','.join(DISABLED['*']['rules']))
    if language == 'auto':
        fields['preferredVariants'] = ','.join(ENGINE_LANGUAGE.values())
    out, detected = [], None
    for start, piece in _pieces(text):
        if not piece.strip():
            continue
        value = _post('/v2/check', {**fields, 'text': piece}, timeout)
        # LanguageTool counts UTF-16 units (Java): a character beyond U+FFFF counts twice there.
        index = None
        if any(ord(c) > 0xFFFF for c in piece):
            index = []
            for k, c in enumerate(piece):
                index += [k] * (2 if ord(c) > 0xFFFF else 1)
            index.append(len(piece))
        detected = detected or ((value.get('language') or {}).get('detectedLanguage') or {}).get('code')
        for m in value.get('matches') or []:
            rule = m.get('rule') or {}
            if index is not None:
                a, b = index[min(m['offset'], len(index) - 1)], index[min(m['offset'] + m['length'], len(index) - 1)]
                m = {**m, 'offset': a, 'length': b - a}
            out.append({'offset': start + m['offset'], 'length': m['length'], 'message': m.get('message') or '',
                        'replacements': [r['value'] for r in m.get('replacements') or [] if r.get('value') is not None][:5],
                        'rule': rule.get('id') or '', 'category': (rule.get('category') or {}).get('id') or '',
                        'issue': rule.get('issueType') or ''})
    return out, (detected or language).split('-')[0]


def unknown_in_variants(words, language):
    """The words of a list that every other variant of the language misses too (VARIANTS)."""
    left = set(words)
    for variant in VARIANTS.get(language, ()):
        if not left:
            break
        flagged, _ = check('\n'.join(sorted(left)), variant, spelling_only=True)
        text = '\n'.join(sorted(left))
        left &= {text[m['offset']:m['offset'] + m['length']] for m in flagged}
    return left


# -- command line -----------------------------------------------------------------------------------------------------

def doctor():
    """What the typo check will use, as a dict; a short check in English and in French when LanguageTool runs."""
    path, major = java()
    report = {'languagetool': VERSION, 'directory': str(directory()), 'switched_on': enabled(),
              'installed': (directory() / 'languagetool-server.jar').is_file(), 'java': path, 'java_version': major}
    reason = unavailable()
    if reason:
        return {**report, 'ok': False, 'reason': reason}
    started = time.monotonic()
    try:
        english, _ = check('This are a test sentense.', 'en')
        french, _ = check('Ils sont partit hier.', 'fr')
    except (Unavailable, OSError, ValueError) as exc:
        return {**report, 'ok': False, 'reason': str(exc)}
    return {**report, 'ok': bool(english) and bool(french), 'seconds': round(time.monotonic() - started, 1),
            'languages': len(languages()), 'test': {'en': [m['rule'] for m in english], 'fr': [m['rule'] for m in french]}}


def main(argv=None):
    import argparse
    parser = argparse.ArgumentParser(prog='python -m mathagent.languagetool',
                                     description='Install and check LanguageTool, the grammar and spelling engine of the typo check.')
    sub = parser.add_subparsers(dest='command', required=True)
    get = sub.add_parser('install', help=f'download LanguageTool {VERSION} from languagetool.org, check it and unpack it')
    get.add_argument('--archive', help=f'install from this LanguageTool-{VERSION}.zip instead of downloading it')
    sub.add_parser('doctor', help='say what the typo check will use, and check a sentence in English and in French')
    args = parser.parse_args(argv)
    if args.command == 'install':
        try:
            install(Path(args.archive) if args.archive else None)
        except (OSError, ValueError) as exc:
            print(f'Installation failed: {exc}', file=sys.stderr)
            return 1
        return 0
    result = doctor()
    print(json.dumps(result, indent=2))
    SERVER.stop()
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
