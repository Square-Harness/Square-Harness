# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Crawler policy for the SquareHarness product token. Transport and caching live with the caller."""
import math
import re
from urllib.parse import quote, urlsplit


def _path(value, *, rule=False):
    """Compare UTF-8 paths, preserving the distinction between e.g. / and an escaped slash."""
    def escape(match):
        char = chr(int(match[1], 16))
        return char if char.isascii() and (char.isalnum() or char in '-._~') else match[0].upper()

    # In a rule '*' and a final '$' are operators. Elsewhere they are
    # literal octets and match their encoded spelling in a rule.
    end = rule and value.endswith('$')
    if end:
        value = value[:-1]
    safe = "/%:!&'()+,;=?@" + ('*' if rule else '')
    return re.sub('%([a-fA-F0-9]{2})', escape, quote(value, safe=safe)) + ('$' if end else '')


def _matches(pattern, path):
    # Only * and a terminal $ are special. Never compile a site's rules as regular expressions.
    exact = pattern.endswith('$')
    parts = pattern.removesuffix('$').split('*')
    if len(parts) == 1:
        return path == parts[0] if exact else path.startswith(parts[0])
    if not path.startswith(parts[0]):
        return False
    start = len(parts[0])
    for part in parts[1:-1]:
        start = path.find(part, start)
        if start < 0:
            return False
        start += len(part)
    if exact:
        return path.endswith(parts[-1], start)
    return parts[-1] in path[start:]


class Robots:
    """Combine all matching groups. A named group takes precedence over the * groups."""
    def __init__(self):
        self.expires_at = 0
        self.rules = []
        self.delay = 0

    def parse(self, lines):
        selected, group, directives = 0, 0, False
        for line in lines:
            name, sep, value = line.lstrip('\ufeff').partition('#')[0].partition(':')
            if not sep:
                continue
            name, value = name.strip().lower(), value.strip()
            if name == 'user-agent':
                if directives:
                    group, directives = 0, False
                group = max(group, {'squareharness': 2, '*': 1}.get(value.lower(), 0))
                if group > selected:
                    self.rules.clear()
                    self.delay = 0
                    selected = group
                continue
            if name not in ('allow', 'disallow', 'crawl-delay'):
                continue
            directives = True
            if not group or group != selected:
                continue
            if name == 'crawl-delay':
                try:
                    delay = float(value)
                except ValueError:
                    continue
                if not math.isfinite(delay):
                    raise ValueError('Invalid crawl delay')
                self.delay = max(self.delay, delay)
            elif value.startswith('/'):
                self.rules.append((_path(value, rule=True), name == 'allow'))

    def can_fetch(self, url):
        parts = urlsplit(url)
        path = _path((parts.path or '/') + ('?' + parts.query if parts.query else ''))
        # Prefer Allow on an equally specific match. Neither * nor $ describes a path octet.
        best = (-1, True)
        for pattern, allow in self.rules:
            rank = (len(pattern.removesuffix('$')) - pattern.count('*'), allow)
            if rank > best and _matches(pattern, path):
                best = rank
        return best[1]
