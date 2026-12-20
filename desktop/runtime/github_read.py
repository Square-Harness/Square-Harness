# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Build one foreground gh read. The native command broker still owns every grant."""
import json
import re
import shlex
import sys


# gh fetches up to 100 items per GraphQL page. A larger limit requests further pages.
PAGE = 100
COMMANDS = {
    'list_issues': ('issue', 'list'), 'list_prs': ('pr', 'list'),
    'view_issue': ('issue', 'view'), 'view_pr': ('pr', 'view'),
    'list_repos': ('repo', 'list'), 'view_repo': ('repo', 'view'),
    'search_repos': ('search', 'repos'),
}
NAME = r'[A-Za-z0-9_][A-Za-z0-9_.-]*'


def schema():
    from mathagent.tools import schema as tool
    return tool('github_read', 'Read GitHub using the desktop GitHub CLI login. List issues and pull requests '
                'separately. Check complete before reporting totals. View one item for its body.',
                {'action': {'type': 'string', 'enum': list(COMMANDS)},
                 'repo': {'type': 'string', 'description': 'OWNER/REPO for issues, pull requests and view_repo.'},
                 'number': {'type': 'integer', 'minimum': 1, 'description': 'Required for view_issue and view_pr.'},
                 'state': {'type': 'string', 'enum': ['all', 'open', 'closed', 'merged'],
                           'description': 'Issue and PR lists default to all. Only PRs can be merged.'},
                 'summary': {'type': 'boolean', 'description': 'Issue and PR counts only, without titles.'},
                 'owner': {'type': 'string', 'description': 'Required for list_repos, optional for search_repos.'},
                 'query': {'type': 'string', 'description': 'Search text for search_repos.'},
                 'limit': {'type': 'integer', 'minimum': 1, 'description': f'List or search size, default {PAGE}.'}},
                ['action'])


def _positive(value):
    return type(value) is int and 0 < value <= sys.maxsize


def _repo(value):
    return isinstance(value, str) and re.fullmatch(f'{NAME}/{NAME}', value)


def _fields(group, verb, summary=False):
    if group == 'search':
        return ('fullName', 'isPrivate')
    if group == 'repo':
        return ('nameWithOwner', 'isPrivate', 'description') if verb == 'view' else ('nameWithOwner', 'isPrivate')
    if verb == 'view':
        return ('number', 'state', 'title', 'body')
    return ('number', 'state') if summary else ('number', 'state', 'title')


def proposal(args):
    if not isinstance(args, dict):
        raise ValueError('Provide a GitHub read request.')
    action = args.get('action')
    if not isinstance(action, str) or action not in COMMANDS:
        raise ValueError('Choose a listed GitHub read action.')
    group, verb = COMMANDS[action]
    allowed = {'action'}
    argv = ['gh', group, verb]
    if verb == 'view' or group in ('issue', 'pr'):
        allowed.add('repo')
        repo = args.get('repo')
        if not _repo(repo):
            raise ValueError('Supply repo as OWNER/REPO.')
        argv.extend([repo] if group == 'repo' else ['--repo', repo])
    if group in ('issue', 'pr'):
        if verb == 'list':
            allowed.update(('state', 'summary'))
            state = args.get('state', 'all')
            if state not in ('open', 'closed', 'all') and not (group == 'pr' and state == 'merged'):
                raise ValueError('Use all, open, closed or (for pull requests only) merged.')
            argv.extend(['--state', state])
            if not isinstance(args.get('summary', False), bool):
                raise ValueError('summary must be a boolean.')
        else:
            allowed.add('number')
            if not _positive(args.get('number')):
                raise ValueError('Provide a positive issue or pull request number.')
            argv.append(str(args['number']))
    else:
        if group == 'search':
            allowed.add('query')
            query = args.get('query')
            if (not isinstance(query, str) or not query.strip() or query.lstrip().startswith('-')
                    or not query.isprintable()):
                raise ValueError('Provide visible search text, without CLI options.')
            argv.append(query)
        if verb == 'list' or group == 'search' and 'owner' in args:
            allowed.add('owner')
            owner = args.get('owner')
            if not isinstance(owner, str) or not (re.fullmatch(NAME, owner) or group == 'search' and owner == '@me'):
                raise ValueError('Provide the GitHub owner name.')
            argv.extend(['--owner', owner] if group == 'search' else [owner])
    if verb != 'view':
        allowed.add('limit')
        limit = args.get('limit', PAGE)
        if not _positive(limit):
            raise ValueError('Use a positive integer limit.')
        argv.extend(['--limit', str(limit)])
    if set(args) - allowed:
        raise ValueError('Supported fields for this action are ' + ', '.join(sorted(allowed)) + '.')
    fields = ','.join(_fields(group, verb, args.get('summary')))
    return {'command': shlex.join([*argv, '--json', fields]), 'reason': 'GitHub · ' + action.replace('_', ' ')}


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('Duplicate JSON field.')
    return result


def _checked(args, output):
    group, verb = COMMANDS[args['action']]
    data = json.loads(output, object_pairs_hook=_unique)
    view = verb == 'view'
    rows = [data] if view else data
    limit = args.get('limit', PAGE)
    if not isinstance(rows, list) or len(rows) > limit:
        raise ValueError('Unexpected list.')
    fields = set(_fields(group, verb, args.get('summary')))
    states = ('OPEN', 'CLOSED', 'MERGED') if group == 'pr' else ('OPEN', 'CLOSED')
    expected = args.get('state', 'all').upper()
    counts = dict.fromkeys(states, 0)
    seen = set()
    for row in rows:
        if not isinstance(row, dict) or row.keys() != fields:
            raise ValueError('Invalid record.')
        for field in ('title', 'body', 'description'):
            if field in row and not (field == 'description' and row[field] is None):
                if not isinstance(row[field], str):
                    raise ValueError('Invalid text.')
                row[field].encode('utf-8')
        if group in ('issue', 'pr'):
            key, state = row['number'], row['state']
            if not _positive(key) or view and key != args['number'] or state not in states:
                raise ValueError('Invalid issue or pull request.')
            if expected not in ('ALL', state) and not (expected == 'CLOSED' and state == 'MERGED'):
                raise ValueError('Unexpected state.')
            counts[state] += 1
        else:
            name = row['fullName' if group == 'search' else 'nameWithOwner']
            # A returned name can start with a dot even when the native parser
            # would decline it as a new command argument. Keep it as data.
            if (not isinstance(name, str) or not re.fullmatch(f'{NAME}/[A-Za-z0-9._-]+', name)
                    or not isinstance(row['isPrivate'], bool)):
                raise ValueError('Invalid repository.')
            key = name.lower()
            if (view and key != args['repo'].lower()
                    or verb == 'list' and key.split('/')[0] != args['owner'].lower()):
                raise ValueError('Unexpected repository.')
        if key in seen:
            raise ValueError('Duplicate record.')
        seen.add(key)
    if view:
        return dict(complete=True, item=data)
    result = dict(complete=False, returned_count=len(rows))
    if not args.get('summary'):
        result['items'] = rows
    if group in ('issue', 'pr'):
        result['repo'] = args['repo']
        result['state_filter'] = args.get('state', 'all')
        result['state_counts'] = counts
    if len(rows) == limit:
        result['message'] = 'Limit reached. Repeat with a larger limit for more records. Do not add overlapping counts.'
    elif group == 'search':
        result['message'] = 'Search results may be incomplete. List repositories by owner for an inventory.'
    else:
        result.update(complete=True, total=len(rows))
    return result


def summarize(args, job):
    """Preserve the broker receipt. Never interpret a failed job or a partial JSON tail as an empty list."""
    if job.get('status') != 'finished' or type(job.get('exit_code')) is not int or job['exit_code'] != 0:
        return dict(job, complete=False)
    receipt = {key: value for key, value in job.items() if key != 'output'}
    if job.get('truncated') is not False:
        return dict(receipt, complete=False, message='Output truncated. For counts use summary=true or request '
                    'separate states. For details request a smaller list or a single item.')
    try:
        return {**receipt, **_checked(args, job['output'])}
    except (ValueError, KeyError, TypeError, RecursionError):
        return dict(receipt, complete=False, message='Could not verify the GitHub response. Counts are unavailable.')
