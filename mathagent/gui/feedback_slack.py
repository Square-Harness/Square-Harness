# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Private Slack report delivery using chat:write and files:write.

Slack's upload flow: getUploadURLExternal -> raw bytes -> completeUploadExternal.
https://docs.slack.dev/messaging/working-with-files/
"""
import json
import os
from pathlib import Path
import re
import urllib.parse
import urllib.request

from .. import runtime


class DeliveryError(ValueError):
    """A safe error whose text never contains a credential or Slack response body."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def settings():
    """No public input can choose a token, recipient channel or upload destination."""
    filename = os.environ.get('SH_FEEDBACK_SLACK_TOKEN_FILE', '')
    channel = os.environ.get('SH_FEEDBACK_SLACK_CHANNEL', '')
    if not filename and not channel:
        return None
    if not filename or not Path(filename).is_absolute() or not re.fullmatch(r'C[A-Z0-9]{8,32}', channel):
        raise DeliveryError('Slack report delivery is not configured correctly')
    from .feedback import _read
    try:
        token = _read(Path(filename), 4096, private=True).decode('ascii').strip()
    except (OSError, ValueError, UnicodeError):
        raise DeliveryError('Slack report delivery credential is unavailable') from None
    if not re.fullmatch(r'(?:xoxb-|xoxe\.xoxb-)[A-Za-z0-9.-]{20,}', token):
        raise DeliveryError('Slack report delivery requires a bot credential')
    return token, channel


def signals_channel(main):
    """Where one compact message per thumb, survey answer and report goes; the reports' channel when unset."""
    channel = os.environ.get('SH_FEEDBACK_SLACK_SIGNALS_CHANNEL', '')
    if not channel:
        return main
    if not re.fullmatch(r'C[A-Z0-9]{8,32}', channel):
        raise DeliveryError('Slack signals channel is not configured correctly')
    return channel


def _request(request, limit=1024 * 1024):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(request, timeout=30) as response:
            if not 200 <= response.status < 300:
                raise DeliveryError('Slack report delivery was not acknowledged')
            body = response.read(limit + 1)
            if len(body) > limit:
                raise DeliveryError('Slack report delivery response was too large')
            return body
    except Exception:
        raise DeliveryError('Slack report delivery was not acknowledged') from None


def _api(token, method, body):
    if method not in {'chat.postMessage', 'chat.update', 'files.getUploadURLExternal', 'files.completeUploadExternal'}:
        raise DeliveryError('Unsupported Slack report operation')
    if method == 'files.getUploadURLExternal':
        data = urllib.parse.urlencode(body).encode('ascii')
        content_type = 'application/x-www-form-urlencoded'
    else:
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        content_type = 'application/json; charset=utf-8'
    request = urllib.request.Request('https://slack.com/api/' + method, data,
        {'Authorization': 'Bearer ' + token, 'Content-Type': content_type}, method='POST')
    try:
        result = json.loads(_request(request))
    except (ValueError, UnicodeError):
        raise DeliveryError('Slack report delivery was not acknowledged') from None
    if not isinstance(result, dict) or result.get('ok') is not True:
        raise DeliveryError('Slack report delivery was not acknowledged')
    return result


def _upload(url, data):
    parsed = urllib.parse.urlsplit(url)
    if (parsed.scheme != 'https' or parsed.hostname != 'files.slack.com' or parsed.port is not None
            or parsed.username or parsed.password or parsed.fragment or not parsed.path.startswith('/upload/v1/')):
        raise DeliveryError('Slack returned an unsafe file upload destination')
    # The signed upload URL authorizes these bytes; never send the bot token here.
    request = urllib.request.Request(url, data, {'Content-Type': 'application/octet-stream'}, method='POST')
    _request(request, limit=4096)


def _message(report, channel):
    label = {'answer': 'Feedback on an answer', 'bug': 'Bug report', 'suggestion': 'Suggestion',
             'math': 'Mathematical feedback', 'other': 'Other feedback'}[report['category']]
    title = 'Square Harness · ' + label
    details = [f'Report: {report["id"]}']
    metadata = report.get('metadata') or {}
    details += [f'{name}: {metadata[name]}' for name in
        ('reporter_email', 'version', 'build', 'model', 'model_scope', 'api_profile', 'service_tier') if metadata.get(name)]
    details.append('Trace: ' + ('included by explicit consent' if report['include_trace'] else 'not included'))
    if report.get('omissions'):
        details.append(f'Trace snapshot notices: {len(report["omissions"])}; see manifest in the attached report ZIP.')
    blocks = [{'type': 'header', 'text': {'type': 'plain_text', 'text': title}},
              {'type': 'section', 'text': {'type': 'plain_text', 'text': '\n'.join(details)}},
              {'type': 'divider'}]
    # Slack section text has a 3000-character limit. Keep the entire <=8000-char description.
    description = report['description']
    for start in range(0, len(description), 2800):
        blocks.append({'type': 'section', 'text': {'type': 'plain_text',
                       'text': description[start:start + 2800], 'emoji': False}})
    fallback = title + '\n' + '\n'.join(details) + '\n\n' + description
    fallback = fallback.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
    summary = _report_lines(report.get('event') or {})
    if summary:
        blocks.insert(2, {'type': 'section', 'text': {'type': 'plain_text', 'text': '\n'.join(summary)}})
    message = {'channel': channel, 'blocks': blocks, 'mrkdwn': False,
               'parse': 'none', 'link_names': False, 'unfurl_links': False, 'unfurl_media': False}
    # Slack can derive accessible text from plain-text blocks. Avoid its 40k
    # fallback truncation if escaping an ampersand-heavy description expands it.
    if len(fallback) < 39000:
        message['text'] = fallback
    if report.get('event'):
        message['metadata'] = _metadata(report['event'])
    return message


_PLAIN = {'mrkdwn': False, 'parse': 'none', 'link_names': False, 'unfurl_links': False, 'unfurl_media': False}


def _escape(text):
    return text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def _metadata(event):
    from .feedback_events import payload
    return {'event_type': 'sh_feedback', 'event_payload': payload(event)}


def _labels(event, value):
    from .feedback_events import DOWN, UP
    names = {item[0]: item[1] for item in (DOWN if value == 'down' else UP)}
    return ', '.join(names.get(reason, reason) for reason in event.get('reasons') or ())


def _tag_labels(event):
    from .feedback_events import TAGS
    names = dict(TAGS.get(event.get('category'), ()))
    return ', '.join(names.get(tag, tag) for tag in event.get('tags') or ())


def _report_lines(event):
    lines = [_rating_line(event)] if event.get('rating') else []
    if event.get('tags'):
        lines.append('Kind: ' + _tag_labels(event))
    return lines


def _rating_line(event):
    value = event.get('value') if event.get('type') == 'rating' else event.get('rating')
    if value not in ('up', 'down'):
        return 'Last answer: not rated'
    # The answer's number in its conversation (1 = its first answer); `answer` is its place in the transcript.
    number = event.get('answer_number')
    line = ('👍 Rated up' if value == 'up' else '👎 Rated down') + (f' (answer #{number})' if number else '')
    reasons = _labels(event, value)
    return line + (' · ' + reasons if reasons else '')


def _context_line(event):
    parts = [event.get('model'), event.get('workers') and 'workers: ' + ', '.join(event['workers']),
             event.get('outputs') and 'outputs: ' + ', '.join(event['outputs']),
             event.get('tester') and 'tester ' + event['tester'], event.get('version') and 'v' + event['version']]
    return ' · '.join(part for part in parts if part)


def _signal(event, channel):
    if event['type'] == 'survey':
        head = 'Survey · How is Square Harness doing? · ' + {'bad': 'Bad', 'okay': 'Okay', 'good': 'Good'}[event['value']]
        if event.get('signal'):
            head += ' · after ' + {'stop': 'Stop', 'pause': 'Pause', 'revert': 'a revert'}[event['signal']]
    elif event['type'] == 'report':
        head = 'Report · ' + {'answer': 'About an answer', 'bug': 'Bug', 'suggestion': 'Idea', 'math': 'Mathematical issue',
                              'other': 'Other'}[event['category']]
        head = ' · '.join([head, *_report_lines(event)])
    else:
        head = _rating_line(event)
    lines = [head]
    if event.get('comment'):
        lines.append('“' + event['comment'] + '”')
    if _context_line(event):
        lines.append(_context_line(event))
    text = '\n'.join(lines)
    return {'channel': channel, 'text': _escape(text)[:39000], 'metadata': _metadata(event),
            'blocks': [{'type': 'section', 'text': {'type': 'plain_text', 'text': chunk, 'emoji': True}}
                       for chunk in [text[start:start + 2800] for start in range(0, len(text), 2800)][:40]]}


def _detail(event, channel):
    """A thumb down in full, for the maintainers' channel: reasons, comment, and the question and answer if shared."""
    title = 'Square Harness · Answer rated down'
    details = [_rating_line(event), _context_line(event), f'Feedback: {event["id"]}']
    if event.get('reporter_email'):
        details.insert(0, 'reporter_email: ' + event['reporter_email'])
    blocks = [{'type': 'header', 'text': {'type': 'plain_text', 'text': title}},
              {'type': 'section', 'text': {'type': 'plain_text', 'text': '\n'.join(d for d in details if d)}}]
    sections = [('Comment', event.get('comment') or ''), ('Question', event.get('question') or ''),
                ('Answer', event.get('answer_text') or '')]
    for name, text in sections:
        if not text:
            continue
        blocks.append({'type': 'divider'})
        blocks.append({'type': 'section', 'text': {'type': 'plain_text', 'text': name + ':'}})
        for start in range(0, len(text), 2800):
            blocks.append({'type': 'section', 'text': {'type': 'plain_text', 'text': text[start:start + 2800], 'emoji': False}})
    fallback = _escape(title + '\n' + '\n'.join(d for d in details if d))
    return {'channel': channel, 'blocks': blocks[:50], 'text': fallback}


def _post(token, message, previous=None):
    """Post a message, or update the one this event already has (`previous` = (channel, ts))."""
    if previous:
        # chat.update takes parse and link_names, not the unfurl options: user text stays plain here too.
        update = {key: value for key, value in message.items() if key in ('text', 'blocks', 'metadata')}
        _api(token, 'chat.update', {'channel': previous[0], 'ts': previous[1], **update,
                                    **{key: _PLAIN[key] for key in ('parse', 'link_names')}})
        return previous[1]
    result = _api(token, 'chat.postMessage', {**message, **_PLAIN})
    timestamp = result.get('ts')
    if result.get('channel') != message['channel'] or not isinstance(timestamp, str) or not re.fullmatch(r'\d+\.\d+', timestamp):
        raise DeliveryError('Slack feedback message was not acknowledged')
    return timestamp


def post_event(event, checkpoint):
    """Post (or update) a thumb's or a survey answer's compact message, and a thumb down's details.

    Returns None when Slack is not configured or in the desktop app (its feedback stays on the computer),
    True once every message is acknowledged."""
    configured = None if runtime.desktop else settings()
    if configured is None:
        return None
    token, main = configured
    signals = signals_channel(main)
    progress = event.setdefault('slack', {})
    previous = (progress['channel'], progress['ts']) if progress.get('ts') else None
    progress.update(channel=previous[0] if previous else signals, ts=_post(token, _signal(event, signals), previous))
    checkpoint()
    detailed = event['type'] == 'rating' and event['value'] == 'down' and (
        event.get('reasons') or event.get('comment') or event.get('question'))
    # Details already posted are updated even when they were all taken back: an unticked question and answer
    # must leave the message too, not only the private copy.
    if detailed or progress.get('detail_ts'):
        message = _detail(event, main)
        if signals == main:  # One channel: the details go in the thread of the compact message.
            message['thread_ts'] = progress['ts']
        else:
            message['metadata'] = _metadata(event)
        before = (progress['detail_channel'], progress['detail_ts']) if progress.get('detail_ts') else None
        progress.update(detail_channel=before[0] if before else main, detail_ts=_post(token, message, before))
        checkpoint()
    return True


def post_report_signal(report):
    """A report's compact message in the signals channel, when it has its own (the report itself carries the
    metadata in the reports' channel). Returns whether one was posted."""
    configured = None if runtime.desktop else settings()
    if configured is None or not report.get('event'):
        return False
    token, main = configured
    signals = signals_channel(main)
    if signals == main:
        return False
    report.setdefault('slack', {})['signal_ts'] = _post(token, _signal(report['event'], signals))
    return True


def deliver(report, archive_bytes, screenshots, checkpoint):
    """Return None when unconfigured, otherwise True only after message and all file acks.

    ``checkpoint`` persists the mutable report after each acknowledged step. A
    partial failure keeps its parent message/file IDs without claiming delivery.
    Screenshots are validated in feedback.py; filenames here are fixed by that module.
    """
    configured = settings()
    if configured is None:
        return None
    token, channel = configured
    progress = {'channel_id': channel, 'stage': 'posting_report', 'files': []}
    report['slack'] = progress
    checkpoint()
    parent = _api(token, 'chat.postMessage', _message(report, channel))
    timestamp = parent.get('ts')
    if parent.get('channel') != channel or not isinstance(timestamp, str) or not re.fullmatch(r'\d+\.\d+', timestamp):
        raise DeliveryError('Slack report message was not acknowledged')
    progress.update(message_ts=timestamp, stage='uploading_files')
    checkpoint()
    attachments = [(name.rsplit('/', 1)[-1], data) for name, data in screenshots]
    attachments.append((f'sh-report-{report["id"]}.zip', archive_bytes))
    for filename, data in attachments:
        result = _api(token, 'files.getUploadURLExternal', {'filename': filename, 'length': len(data)})
        identifier, url = result.get('file_id'), result.get('upload_url')
        if not isinstance(identifier, str) or not re.fullmatch(r'F[A-Z0-9]{8,32}', identifier) or not isinstance(url, str):
            raise DeliveryError('Slack report upload was not acknowledged')
        item = {'id': identifier, 'name': filename, 'stage': 'allocated'}
        progress['files'].append(item)
        checkpoint()
        _upload(url, data)
        item['stage'] = 'uploaded'
        checkpoint()
    progress['stage'] = 'sharing_files'
    checkpoint()
    files = [{'id': item['id'], 'title': item['name']} for item in progress['files']]
    result = _api(token, 'files.completeUploadExternal', {'files': files,
        'channel_id': channel, 'thread_ts': timestamp})
    acknowledged = result.get('files')
    if (not isinstance(acknowledged, list) or any(not isinstance(item, dict) for item in acknowledged)
            or {item.get('id') for item in acknowledged} != {item['id'] for item in files}):
        raise DeliveryError('Slack report files were not acknowledged')
    for item in progress['files']:
        item['stage'] = 'shared'
    progress['stage'] = 'delivered'
    checkpoint()
    return True
