#!/usr/bin/env python3
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""The same short scenarios on every model of the hosted picker, on a real server.

Run it before a model is added to the picker, and after a change to routing, limits or the transport:

    OPENROUTER_API_KEY_FILE=.local/openrouter/credential python scripts/test-models-live.py

It starts its own interface on a free port with a temporary workspace, sends each scenario to each model in its
own conversation, and prints one row per model and scenario. It never touches an existing interface or
workspace. The scenarios are chosen so that a routing choice, a capacity or a reading limit that fits one model
only shows as a failed row: a direct answer, a text file, a workbook that is longer than one page of the
default reader, a pasted proof to check, a short proof, and the conversation title. These are smoke checks of
compatibility, not a measure of quality. Use --models to restrict the run and --output to keep the details.
"""
import argparse
import contextlib
import json
import os
from pathlib import Path
import re
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from mathagent.gui import store  # noqa: E402
from mathagent.openrouter import MODEL_CHOICES  # noqa: E402

GRADES = [13, 16.5, 10, 15.5, 12, 12, 18.5, 13.5, 12.5, 15, 16, 12.5, 14.5, 10, 11.5, 9, 11, 13.5, 8.5, 12.5, 14,
          10.5, 9.5, 12, 11, 13, 7.5, 15]
NOTES = ('# Working notes\n\n## Lemma 1\nFor all $x>0$, $\\log x \\le x-1$.\n\n'
         '## Lemma 2\nLet $C = 17/4$. Then for every $n\\ge 1$, $\\sum_{k=1}^n k^{-2} \\le C$.\n\n'
         '## Remark\nThe constant in Lemma 2 is not sharp.\n')
PASTED = ('Check this proof.\n\nClaim. The sum of two even integers is even.\n\n'
          'Proof. Let a = 2m and b = 2n with m, n integers. Then a + b = 2(m + n), which is even. QED')
DONE = {'complete', 'failed', 'interrupted', 'incomplete', 'paused', 'set_aside'}


def number_near(text, value, tolerance=0.06):
    """Whether the answer states this figure (a decimal comma is accepted)."""
    found = [float(item.replace(',', '.')) for item in re.findall(r'(?<![\w.])\d+[.,]\d+|(?<![\w.,])\d+(?![\w.,]\d)', text)]
    return any(abs(item - value) <= tolerance for item in found)


def scenarios():
    mean, deviation = statistics.mean(GRADES), statistics.stdev(GRADES)
    return [
        ('direct', 'What is the dimension of the space of real symmetric 3 by 3 matrices? Answer in one sentence.', [],
         lambda answer, state: '6' in answer),
        ('text file', 'In notes.md, what is the value of the constant C in Lemma 2, and what does the remark say about it?',
         ['notes.md'], lambda answer, state: '17' in answer and 'sharp' in answer.lower()),
        ('workbook', 'Please plot the grade distribution, give me also mean and SD', ['grades.xlsx'],
         lambda answer, state: number_near(answer, mean) and number_near(answer, deviation)),
        ('proof check', PASTED, [], lambda answer, state: bool(answer.strip())),
        ('proof', 'Prove that every group of order p^2, with p prime, is abelian.', [],
         lambda answer, state: bool(answer.strip()) and any(
             (child.get('action') or {}).get('mode') == 'prove' and child.get('status') == 'complete'
             for child in state.get('children') or [])),
    ]


class Server:
    def __init__(self, workspace, log):
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        environment = {key: value for key, value in os.environ.items()
                       if key not in ('SQUARE_OPENAI_THINKING_FRACTION', 'SQUARE_OPENAI_STRUCTURED_THINKING_FRACTION',
                                      'SH_FEEDBACK_WEBHOOK_FILE', 'SH_FEEDBACK_SLACK_TOKEN_FILE', 'SH_FEEDBACK_SLACK_CHANNEL',
                                      'SH_FEEDBACK_SLACK_SIGNALS_CHANNEL')}
        environment['PYTHONPATH'] = str(ROOT)
        self.log = open(log, 'w')
        self.process = subprocess.Popen(
            [sys.executable, '-m', 'mathagent', '--gui', '--no-browser', '--gui-host', '127.0.0.1', '--gui-port', str(port),
             '--workspace', str(workspace), '--backend', 'openai', '--api-profile', 'openrouter', '--allow-remote-model'],
            cwd=ROOT, env=environment, stdin=subprocess.DEVNULL, stdout=self.log, stderr=subprocess.STDOUT)
        token = workspace / '.mathagent' / 'gui-token'
        address = None
        for _ in range(60):
            found = re.search(r'http://127\.0\.0\.1:\d+', Path(log).read_text(errors='replace'))
            if found and token.is_file():
                address = found.group(0)
                break
            if self.process.poll() is not None:
                break
            time.sleep(0.5)
        if address is None:
            self.close()
            raise SystemExit('The interface did not start; see ' + str(log))
        self.address, self.token = address, token.read_text().strip()

    def api(self, method, path, body=None):
        request = urllib.request.Request(self.address + path, data=None if body is None else json.dumps(body).encode(),
                                         method=method, headers={'Authorization': 'Bearer ' + self.token,
                                                                 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return json.loads(response.read() or b'{}')
        except urllib.error.HTTPError as exc:
            return {'http_error': exc.code, 'body': exc.read().decode('utf-8', 'replace')[:400]}

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()  # this process only, by its own handle
            try:
                self.process.wait(20)
            except subprocess.TimeoutExpired:
                self.process.kill()
        self.log.close()


def run(server, workspace, model, name, prompt, files, passed, seconds, rows, lock):
    chat = server.api('POST', '/api/chats', {'mode': 'free', 'model': model})
    row = {'model': model, 'scenario': name}
    if 'id' not in chat:
        row.update(ok=False, detail=str(chat)[:200])
    else:
        start = time.monotonic()
        sent = server.api('POST', f"/api/chats/{chat['id']}/route", {'content': prompt, 'files': files, 'model': model})
        refused = None
        while 'http_error' not in sent and time.monotonic() - start < seconds:
            time.sleep(3)
            saved = store.load_chat(workspace, chat['id'])
            state = saved.get('assistant_state') or {}
            refused = next((item['content'] for item in saved['transcript'] if item.get('role') == 'notice' and item.get('discarded')), None)
            answered = any(item.get('role') == 'assistant' for item in saved['transcript'])
            if refused or (state.get('status') in DONE and (answered or state.get('status') != 'complete')):
                break
        saved = store.load_chat(workspace, chat['id'])
        state = saved.get('assistant_state') or {}
        answer = next((item.get('content', '') for item in reversed(saved['transcript']) if item.get('role') == 'assistant'), '')
        routing = state.get('proof_routing') or {}
        row.update(seconds=round(time.monotonic() - start), status=state.get('status'), route=routing.get('route'),
                   handed_back=[item['mode'] for item in routing.get('unrunnable') or []],
                   workers=[(child.get('action') or {}).get('mode') for child in state.get('children') or []],
                   answer=answer[:400], chat=chat['id'],
                   detail=(refused or sent.get('body') or state.get('error') or '')[:300] if 'http_error' in sent or refused or state.get('status') != 'complete' else '')
        row['ok'] = bool(state.get('status') == 'complete' and not refused and passed(answer, state))
        if not row['ok'] and not row['detail']:
            row['detail'] = 'The answer does not hold the expected content: ' + answer[:160].replace('\n', ' ')
    with lock:
        rows.append(row)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--models', nargs='*', default=list(MODEL_CHOICES), help='Model ids of the picker (default: all)')
    parser.add_argument('--seconds', type=int, default=900, help='Longest wait for one scenario')
    parser.add_argument('--output', type=Path, help='Write every row as JSON to this file')
    parser.add_argument('--keep', type=Path, help='A new folder to run in and keep, with the conversations and the server log')
    options = parser.parse_args()
    unknown = [model for model in options.models if model not in MODEL_CHOICES]
    if unknown:
        parser.error('Not in the picker: ' + ', '.join(unknown))
    if not (os.environ.get('OPENROUTER_API_KEY_FILE') or os.environ.get('OPENROUTER_API_KEY')):
        parser.error('Set OPENROUTER_API_KEY_FILE (see scripts/setup-openrouter.py)')
    from openpyxl import Workbook
    if options.keep is not None:
        options.keep.mkdir(parents=True)  # a new folder: never an existing workspace
    with (tempfile.TemporaryDirectory(prefix='sh-models-') if options.keep is None
          else contextlib.nullcontext(str(options.keep.resolve()))) as folder:
        workspace = Path(folder) / 'workspace'
        workspace.mkdir()
        (workspace / 'notes.md').write_text(NOTES)
        book = Workbook()
        sheet = book.active
        sheet.append(['Student', 'Grade /20'])
        for index, grade in enumerate(GRADES, 1):
            sheet.append([f'S{index:02d}', grade])
        book.save(workspace / 'grades.xlsx')
        server = Server(workspace, Path(folder) / 'server.log')
        rows, lock = [], threading.Lock()
        try:
            cases = scenarios()
            # One model at a time: its scenarios together stay within the interface's conversation limit.
            for model in options.models:
                threads = [threading.Thread(target=run, args=(server, workspace, model, *case, options.seconds, rows, lock))
                           for case in cases]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join()
                time.sleep(20)  # the title of each conversation is written by a separate short call
                for row in [row for row in rows if row['model'] == model and row['scenario'] == 'direct' and row.get('chat')]:
                    saved = store.load_chat(workspace, row['chat'])
                    with lock:
                        rows.append({'model': model, 'scenario': 'title', 'ok': saved.get('title_source') == 'generated',
                                     'answer': saved.get('title') or '', 'detail': '' if saved.get('title_source') == 'generated'
                                     else 'No title was generated.'})
        finally:
            server.close()
    order = {name: index for index, (name, *_) in enumerate(scenarios())}
    for row in sorted(rows, key=lambda row: (options.models.index(row['model']), order.get(row['scenario'], 99))):
        mark = 'pass' if row['ok'] else 'FAIL'
        extra = ' handed back: ' + ', '.join(row['handed_back']) if row.get('handed_back') else ''
        print(f"{mark}  {MODEL_CHOICES[row['model']].name:26} {row['scenario']:12} {str(row.get('seconds', '')):>4}s "
              f"route={row.get('route')}{extra}" + (f"\n      {row['detail']}" if row.get('detail') else ''))
    if options.output:
        options.output.write_text(json.dumps(rows, indent=1, ensure_ascii=False))
    failed = sum(not row['ok'] for row in rows)
    print(f'\n{len(rows) - failed} of {len(rows)} rows passed.')
    raise SystemExit(1 if failed else 0)


if __name__ == '__main__':
    main()
