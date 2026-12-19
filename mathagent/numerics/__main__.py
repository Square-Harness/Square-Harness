# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Manage the Python sandbox: ``python -m mathagent.numerics <command>``.

  build              Build the pinned sandbox image (Docker)
  doctor             Check the sandbox (Docker and its image, or the desktop helper) and a test run
  list / show ID     Inspect the saved experiments of a workspace
  rerun ID           Re-execute a saved experiment with its code, seed, parameters and limits
  clean              Remove leftover sandbox containers (stopped, or left by a server that is gone;
                     never a live run of another server)
"""
import argparse
from dataclasses import fields
import json
from pathlib import Path
import subprocess
import sys

from .artifacts import ExperimentStore
from .executor import CONTENT_LABEL, DOCKER_DIR, IMAGE, DockerExecutor, SandboxUnavailable, content_digest, docker_environment
from .policy import SANITY_DEFAULTS, Limits
from .session import BACKENDS, make_executor


def main(argv=None):
    p = argparse.ArgumentParser(prog='python -m mathagent.numerics', description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--image', default=IMAGE, help='Sandbox image (default: %(default)s)')
    p.add_argument('--backend', choices=BACKENDS, help='docker (default) or local (the desktop sandbox helper); '
                   'default: SQUARE_NUMERICS_BACKEND, else docker')
    sub = p.add_subparsers(dest='command', required=True)
    build = sub.add_parser('build')
    build.add_argument('--platform', help='e.g. linux/amd64 or linux/arm64 (default: this machine)')
    sub.add_parser('doctor')
    for name in ('list', 'show', 'rerun'):
        command = sub.add_parser(name)
        if name != 'list':
            command.add_argument('experiment_id')
        command.add_argument('--workspace', type=Path, default=Path('.'))
    sub.add_parser('clean')
    args = p.parse_args(argv)
    executor = DockerExecutor(args.image) if args.command == 'build' else make_executor(args.image, backend=args.backend)
    try:
        if args.command == 'build':
            command = [executor._cli(), 'build', '--tag', args.image, '--label', f'{CONTENT_LABEL}={content_digest()}',
                       *(['--platform', args.platform] if args.platform else []), str(DOCKER_DIR)]
            print('$ ' + ' '.join(command), flush=True)
            return subprocess.call(command, env=docker_environment())
        if args.command == 'doctor':
            print(json.dumps(executor.probe(refresh=True), indent=1))
            result = executor.run('import numpy, scipy, sympy, mpmath, matplotlib as m, pandas, sklearn, networkx, skfem\n'
                                  'print(*(x.__version__ for x in (numpy, scipy, sympy, mpmath, m, pandas, sklearn, '
                                  'networkx, skfem)))', SANITY_DEFAULTS)
            print(f'Test run: {result.status} in {result.wall_seconds:.2f} s: {result.stdout.strip()}')
            return 0 if result.ok else 1
        experiments = ExperimentStore(getattr(args, 'workspace', '.'))
        if args.command == 'list':
            for item in experiments.list():
                item = {key: _shown(item.get(key)) for key in ('id', 'skill', 'status', 'purpose')}
                print(f'{item["id"]}  {item["skill"]:<24} {item["status"]:<12} {item["purpose"]}')
        elif args.command == 'show':
            print(json.dumps(experiments.read_saved(args.experiment_id), indent=1, ensure_ascii=False))
        elif args.command == 'rerun':
            record = experiments.read_saved(args.experiment_id)
            if not all(f.name in (record.get('limits') or {}) for f in fields(Limits)) or record.get('truncated'):
                raise ValueError('This historical record lacks the original code, parameters or complete resource limits for a rerun.')
            limits = Limits(**{f.name: record['limits'][f.name] for f in fields(Limits)})
            parameters = record.get('parameters')
            if record.get('web_inputs') is not None:
                if parameters is not None and not isinstance(parameters, dict):
                    raise ValueError('This record\'s parameters are malformed, so the run cannot be repeated.')
                parameters = {**(parameters or {}), 'web_data': _web_data(args.workspace, record['web_inputs'])}
            result = executor.run(record['code'], limits, seed=record.get('seed'), parameters=parameters)
            saved = experiments.save(code=record['code'], result=result, limits=limits, policy=record['skill'],
                                     image=executor.probe(), seed=record.get('seed'), parameters=record.get('parameters'),
                                     purpose=f'rerun of {args.experiment_id}', explicit=True,
                                     web_inputs=record.get('web_inputs'))
            print(json.dumps(result.as_dict(), indent=1, ensure_ascii=False))
            print(f'Saved {saved["id"]}')
            return 0 if result.ok else 1
        elif args.command == 'clean':
            names = executor.leftovers(mine=False)
            for name in names:
                executor.remove(name)
            print(f'Removed {len(names)} leftover sandbox container(s).')
        return 0
    except (SandboxUnavailable, ValueError, OSError) as exc:
        print(f'Error: {exc}', file=sys.stderr)
        return 2


def _shown(value):
    """A saved field as one terminal-safe line: control and other nonprinting characters (a model writes the
    purpose) are shown escaped, so they cannot move the cursor, erase rows or set the window title."""
    return ''.join(c if c.isprintable() else repr(c)[1:-1] for c in str(value or ''))


def _web_data(workspace, inputs):
    """The cited public text a run read, reloaded offline from the workspace cache and checked against its hashes."""
    from ..literature import LiteratureTools
    from ..web import WebTools
    if not isinstance(inputs, dict) or not all(isinstance(source, dict) for source in inputs.values()):
        raise ValueError('This record\'s web inputs are malformed, so the run cannot be repeated.')
    web = WebTools(LiteratureTools(workspace, online=False))
    data = {}
    for key, source in inputs.items():
        try:
            data[key] = web.data_text(source)
        except (ValueError, OSError, KeyError, TypeError) as exc:
            raise ValueError(f'The cited web data {key} ({source.get("source_url")}) is no longer in this workspace\'s '
                             f'cache as it was read, so the run cannot be repeated: {exc}') from exc
    return data


if __name__ == '__main__':
    sys.exit(main())
