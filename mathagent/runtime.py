# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""One launch policy per process. Command authority stays on the native socket."""
import os
import re

DESKTOP_ENV = ('SQUARE_NUMERICS_BACKEND', 'SQUARE_SANDBOX_HELPER', 'SQUARE_SANDBOX_ROOT',
               'SQUARE_TEX_BIN', 'SQUARE_TEX_AUTOINSTALL')
desktop = False


class CommandDeferred(Exception):
    """A native wait yielded to the conversation inbox. The tool call is still open."""


def configure(args, *, native=False, commands=None):
    """Called once before constructing the GUI, clients or worker threads."""
    global desktop
    hosted = 'SH_DEEPINFRA_QUOTA_FILE' in os.environ
    if hosted and (native or commands is not None or args.allow_python or args.python_backend == 'local'):
        raise ValueError('Hosted instances cannot enable the desktop runtime or unsandboxed Python.')
    if commands is not None and not native:
        raise ValueError('Desktop commands require the native entry point.')
    if native:
        if not args.gui or args.gui_host != '127.0.0.1' or args.allow_python or args.python_backend == 'docker':
            raise ValueError('The desktop app requires the personal loopback GUI and local sandbox.')
        args.python_backend = 'local'
    elif args.gui or hosted:
        if args.python_backend == 'local':
            raise ValueError('The server uses Docker. Launch the desktop app for the local sandbox.')
        args.python_backend = 'docker'
        # The launcher prepends its managed TinyTeX bin directory.
        tex = os.environ.get('SQUARE_TEX_BIN')
        if tex and os.environ.get('PATH', '').startswith(tex + os.pathsep):
            os.environ['PATH'] = os.environ['PATH'][len(tex) + 1:]
        for name in DESKTOP_ENV:
            os.environ.pop(name, None)
    args.desktop_runtime = desktop = native


# Only the trusted, bundled Markdown sources use these editorial delimiters.
_BLOCK = re.compile(r'^<!-- (desktop|server) -->\n(.*?)^<!-- /\1 -->\n?', re.M | re.S)


def instructions(text):
    """Select the guide and skill text for this launch before extracting headings."""
    audience = 'desktop' if desktop else 'server'
    return _BLOCK.sub(lambda match: match[2] if match[1] == audience else '', text)
