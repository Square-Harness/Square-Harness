#!/usr/bin/env python3
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
"""Check a release tag against mathagent.__version__ and print the Tauri config override.

    python3 desktop/release-version.py --platform macos|linux [--tag v1.1.0rc1] [--build N]
    python3 desktop/release-version.py --semver [--tag v1.1.0rc1]

Needs `packaging` (pip install packaging). Without --tag, the package version is used (test
builds). The tag and the package version are compared as PEP 440 versions, so `v1.1.0-rc.1`
matches `1.1.0rc1`. Output (stdout): a JSON object for `tauri build --config`.

- Linux: `version` is SemVer with the prerelease (`1.1.0-rc.1`), so the .deb keeps it.
- macOS: `version` (CFBundleShortVersionString) stays numeric (`1.1.0`), as Apple expects;
  `bundle.macOS.bundleVersion` (CFBundleVersion) is `1.1.0.<build>`.
"""
import argparse
import json
import re
import sys
from pathlib import Path

from packaging.version import InvalidVersion, Version

ROOT = Path(__file__).resolve().parents[1]


def package_version():
    text = (ROOT / 'mathagent' / '__init__.py').read_text(encoding='utf-8')
    match = re.search(r"^__version__ = '([^']+)'$", text, re.MULTILINE)
    if not match:
        sys.exit('mathagent/__init__.py has no __version__')
    return Version(match.group(1))


def semver(version):
    if version.epoch or version.post is not None or version.dev is not None or version.local:
        sys.exit(f'{version} has an epoch, post, dev or local part; desktop releases use X.Y.Z or X.Y.Z(a|b|rc)N')
    core = '.'.join(str(part) for part in (list(version.release) + [0, 0])[:3])
    if version.pre is None:
        return core
    label = {'a': 'alpha', 'b': 'beta', 'rc': 'rc'}[version.pre[0]]
    return f'{core}-{label}.{version.pre[1]}'


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--platform', choices=('macos', 'linux'))
    parser.add_argument('--semver', action='store_true', help='print only the SemVer version (for file names)')
    parser.add_argument('--tag', help='release tag, such as v1.1.0 or v1.1.0rc1')
    parser.add_argument('--build', type=int, default=0, help='CI build number for CFBundleVersion')
    options = parser.parse_args()
    version = package_version()
    if options.tag is not None:
        try:
            tagged = Version(options.tag.removeprefix('v'))
        except InvalidVersion:
            sys.exit(f'Tag {options.tag!r} is not a version')
        if tagged != version:
            sys.exit(f'Tag {options.tag} does not match mathagent.__version__ {version}')
    full = semver(version)
    if options.semver:
        print(full)
        return
    if options.platform is None:
        parser.error('--platform is required unless --semver is given')
    numeric = full.split('-')[0]
    if options.platform == 'linux':
        override = {'version': full}
    else:
        override = {'version': numeric, 'bundle': {'macOS': {'bundleVersion': f'{numeric}.{options.build}'}}}
    print(json.dumps(override))


if __name__ == '__main__':
    main()
