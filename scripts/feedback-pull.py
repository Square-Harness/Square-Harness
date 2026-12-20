#!/usr/bin/env python3
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Read Square Harness feedback back from Slack and summarize it.

Reads the reports' channel and the signals channel with `conversations.history` and keeps only the messages
that carry Square Harness metadata (`sh_feedback`): thumbs, survey answers, and reports sent since that metadata
exists. Older reports carry none and are skipped. The bot needs `channels:history` (`groups:history` for a private
channel). Nothing is sent anywhere; the token is read from a private file and never printed.

Writes into --out: events.jsonl and events.csv (one row per event, its latest version), ratings.csv (the last
rating of each answer), weekly.csv, and prints the rate tables.
"""

import argparse
import collections
import csv
import datetime
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

FIELDS = ('id', 'type', 'value', 'rating', 'category', 'tags', 'reasons', 'comment', 'trigger', 'signal', 'tester', 'chat_id', 'answer', 'answer_number',
          'model', 'api_profile', 'version', 'build', 'chat_mode', 'answer_mode', 'workers', 'outputs', 'done_reason',
          'created_at', 'updated_at', 'channel', 'ts')
SCORE = {'bad': 0, 'okay': 1, 'good': 2}


def token(filename):
    path = Path(filename)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) & 0o077:
        sys.exit(f'{path}: the token file must be a regular file readable only by you (chmod 600)')
    value = path.read_text(encoding='ascii').strip()
    if not re.fullmatch(r'(?:xoxb-|xoxe\.xoxb-|xoxp-)[A-Za-z0-9.-]{20,}', value):
        sys.exit(f'{path}: not a Slack token')
    return value


def history(secret, channel, oldest):
    """Every top-level message of `channel` since `oldest`, with its metadata."""
    cursor = ''
    while True:
        query = {'channel': channel, 'limit': 200, 'include_all_metadata': 'true', 'oldest': oldest}
        if cursor:
            query['cursor'] = cursor
        request = urllib.request.Request('https://slack.com/api/conversations.history?' + urllib.parse.urlencode(query),
                                         headers={'Authorization': 'Bearer ' + secret})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                body = json.loads(response.read())
        except urllib.error.HTTPError as error:
            if error.code == 429:  # Slack says how long to wait.
                time.sleep(int(error.headers.get('Retry-After', '1')))
                continue
            sys.exit(f'Slack answered HTTP {error.code} for channel {channel}')
        if not body.get('ok'):
            hint = {'missing_scope': ' (add channels:history, or groups:history for a private channel, and reinstall the app)',
                    'not_in_channel': ' (invite the bot to the channel)', 'channel_not_found': ' (check the channel id)'}
            sys.exit(f'Slack refused to read {channel}: {body.get("error")}{hint.get(body.get("error"), "")}')
        yield from body.get('messages') or ()
        cursor = (body.get('response_metadata') or {}).get('next_cursor') or ''
        if not cursor:
            return


def _number(value):
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


def newer(event):
    """Order of an event's versions: its last change, then its Slack message (`ts` grows with time). Slack lists
    newest first, so ties must not be left to reading order; older messages carry whole seconds only."""
    return _number(event.get('updated_at') or event.get('created_at')), _number(event.get('ts'))


def events(secret, channels, oldest):
    latest = {}
    for channel in channels:
        for message in history(secret, channel, oldest):
            metadata = message.get('metadata') or {}
            payload = metadata.get('event_payload')
            if metadata.get('event_type') != 'sh_feedback' or not isinstance(payload, dict) or not payload.get('id'):
                continue
            event = {**payload, 'channel': channel, 'ts': message.get('ts', '')}
            # A report or a thumb down can appear in both channels, and a thumb is updated in place: keep its latest.
            known = latest.get(event['id'])
            if known is None or newer(event) > newer(known):
                latest[event['id']] = event
    return sorted(latest.values(), key=lambda event: (_number(event.get('created_at')), _number(event.get('ts'))))


def ratings(found):
    """The last thumb of each answer: from the thumbs under answers and from the form's optional thumb."""
    last = {}
    for event in found:
        value = event.get('value') if event.get('type') == 'rating' else event.get('rating')
        if value not in ('up', 'down') or not event.get('chat_id') or event.get('answer') is None:
            continue
        key = event['chat_id'], event['answer']
        # A changed mind is a new event: the one given last wins, then its latest version.
        order = (_number(event.get('created_at')), *newer(event))
        if key not in last or order > last[key][0]:
            last[key] = order, {**event, 'thumb': value}
    return [event for _, event in last.values()]


def week(event):
    day = datetime.datetime.fromtimestamp(event.get('created_at') or 0, datetime.timezone.utc).date()
    year, number, _ = day.isocalendar()
    return f'{year}-W{number:02d}'


def table(title, rows, header):
    print(f'\n{title}')
    if not rows:
        print('  (none)')
        return
    widths = [max(len(str(row[i])) for row in [header, *rows]) for i in range(len(header))]
    for row in [header, *rows]:
        print('  ' + '  '.join(str(cell).ljust(width) for cell, width in zip(row, widths)))


def rate_rows(rated, key):
    groups = collections.defaultdict(lambda: [0, 0])
    for event in rated:
        for name in key(event):
            groups[name or '(none)'][event['thumb'] == 'down'] += 1
    return sorted(([name, up + down, down, f'{down / (up + down):.0%}'] for name, (up, down) in groups.items()),
                  key=lambda row: -row[1])


def write_csv(path, rows, fields):
    with open(path, 'w', newline='', encoding='utf-8') as stream:
        writer = csv.DictWriter(stream, fields, extrasaction='ignore')
        writer.writeheader()
        writer.writerows(rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--token-file', default=os.environ.get('SH_FEEDBACK_SLACK_TOKEN_FILE'),
                        help='private file holding the bot token (default: $SH_FEEDBACK_SLACK_TOKEN_FILE)')
    parser.add_argument('--channel', action='append',
                        help='channel id to read, repeatable (default: $SH_FEEDBACK_SLACK_CHANNEL and $SH_FEEDBACK_SLACK_SIGNALS_CHANNEL)')
    parser.add_argument('--since', help='first day to read, YYYY-MM-DD (default: everything)')
    parser.add_argument('--out', required=True, help='new or empty folder for the exports')
    args = parser.parse_args()
    if not args.token_file:
        parser.error('give --token-file or set SH_FEEDBACK_SLACK_TOKEN_FILE')
    channels = args.channel or [value for value in dict.fromkeys(
        (os.environ.get('SH_FEEDBACK_SLACK_CHANNEL'), os.environ.get('SH_FEEDBACK_SLACK_SIGNALS_CHANNEL'))) if value]
    if not channels or any(not re.fullmatch(r'[CG][A-Z0-9]{8,32}', channel) for channel in channels):
        parser.error('give channel ids with --channel (C… or G…) or set SH_FEEDBACK_SLACK_CHANNEL')
    oldest = '0'
    if args.since:
        oldest = str(datetime.datetime.strptime(args.since, '%Y-%m-%d').replace(tzinfo=datetime.timezone.utc).timestamp())
    out = Path(args.out)
    if out.exists() and any(out.iterdir()):
        parser.error(f'{out} is not empty')
    out.mkdir(parents=True, exist_ok=True)

    found = events(token(args.token_file), channels, oldest)
    rated = ratings(found)
    with open(out / 'events.jsonl', 'w', encoding='utf-8') as stream:
        for event in found:
            stream.write(json.dumps(event, ensure_ascii=False) + '\n')
    write_csv(out / 'events.csv', found, FIELDS)
    write_csv(out / 'ratings.csv', rated, ('thumb', *FIELDS))

    weekly = collections.defaultdict(lambda: {'ratings': 0, 'down': 0, 'surveys': 0, 'score': 0, 'reports': 0})
    for event in rated:
        weekly[week(event)]['ratings'] += 1
        weekly[week(event)]['down'] += event['thumb'] == 'down'
    for event in found:
        if event.get('type') == 'survey' and event.get('value') in SCORE:
            weekly[week(event)]['surveys'] += 1
            weekly[week(event)]['score'] += SCORE[event['value']]
        elif event.get('type') == 'report':
            weekly[week(event)]['reports'] += 1
    weeks = [{'week': name, 'ratings': row['ratings'], 'down_share': f'{row["down"] / row["ratings"]:.2f}' if row['ratings'] else '',
              'surveys': row['surveys'], 'survey_mean_0_to_2': f'{row["score"] / row["surveys"]:.2f}' if row['surveys'] else '',
              'reports': row['reports']} for name, row in sorted(weekly.items())]
    write_csv(out / 'weekly.csv', weeks, ('week', 'ratings', 'down_share', 'surveys', 'survey_mean_0_to_2', 'reports'))

    split = lambda name: lambda event: (event.get(name) or '').split(',') if event.get(name) else ['']
    print(f'{len(found)} events, {len(rated)} rated answers, from {", ".join(channels)}')
    header = ['', 'rated', 'down', 'down share']
    table('Thumbs by model', rate_rows(rated, lambda event: [event.get('model')]), ['model', *header[1:]])
    table('Thumbs by worker (an answer counts for each worker of its turn)', rate_rows(rated, split('workers')), ['worker', *header[1:]])
    table('Thumbs by version', rate_rows(rated, lambda event: [event.get('version')]), ['version', *header[1:]])
    reasons = collections.Counter((event['thumb'], reason) for event in rated for reason in split('reasons')(event) if reason)
    table('Reasons', [[thumb, reason, count] for (thumb, reason), count in reasons.most_common()], ['thumb', 'reason', 'count'])
    kinds = collections.Counter((event.get('category'), tag) for event in found if event.get('type') == 'report'
                                for tag in split('tags')(event) if tag)
    table('Report kinds', [[category, tag, count] for (category, tag), count in kinds.most_common()], ['topic', 'kind', 'count'])
    surveys = collections.Counter(event.get('value') for event in found if event.get('type') == 'survey')
    table('Survey', [[value, surveys[value]] for value in SCORE], ['answer', 'count'])
    # Random appearances against those after a signal (Stop, Pause, a revert): does the signal find bad moments?
    by_trigger = collections.defaultdict(collections.Counter)
    for event in found:
        if event.get('type') == 'survey' and event.get('value') in SCORE:
            by_trigger[event.get('signal') or 'random'][event['value']] += 1
    table('Survey by trigger', [[name, sum(row.values()), *(row[value] for value in SCORE),
                                 f'{row["bad"] / sum(row.values()):.2f}'] for name, row in sorted(by_trigger.items())],
          ['trigger', 'answers', *SCORE, 'bad share'])
    table('By week', [[row['week'], row['ratings'], row['down_share'], row['surveys'], row['survey_mean_0_to_2'], row['reports']]
                      for row in weeks], ['week', 'ratings', 'down share', 'surveys', 'survey mean (0-2)', 'reports'])
    print(f'\nWrote {out}/events.jsonl, events.csv, ratings.csv, weekly.csv')


if __name__ == '__main__':
    main()
