// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The email format of an answer: what the model writes in an ```email block. Header lines
// (To, Cc, Bcc, Subject), a blank line, then the message as plain text. The text is untrusted
// and is only ever shown as text; the one link built from it is a mailto: address.

export type EmailDraft = { to: string; cc: string; bcc: string; subject: string; body: string }

// A model writing in the language of the message may also translate the header names.
const FIELDS: [keyof Omit<EmailDraft, 'body'>, RegExp][] = [
  ['to', /^(?:to|à|a|pour|destinataires?|an|para)$/i],
  ['cc', /^(?:cc|copie)$/i],
  ['bcc', /^(?:bcc|cci)$/i],
  ['subject', /^(?:subject|objet|sujet|betreff|asunto|oggetto)$/i],
]
const HEADER = /^\s*\**([\p{L}]{1,14})\**\s*:\s*\**\s*(.*?)\s*\**\s*$/u

/** The fields and the message of an email block; a block with no header lines is all message. */
export function parseEmail(source: string): EmailDraft {
  const draft: EmailDraft = { to: '', cc: '', bcc: '', subject: '', body: '' }
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  let index = 0
  while (index < lines.length && !lines[index].trim()) index++
  for (; index < lines.length; index++) {
    const match = HEADER.exec(lines[index])
    const field = match && FIELDS.find(([, names]) => names.test(match[1]))?.[0]
    if (!match || !field || draft[field]) break
    draft[field] = match[2]
  }
  draft.body = lines.slice(index).join('\n').replace(/^\n+/, '').trimEnd()
  return draft
}

const ADDRESS = /[^\s<>,;:"'()[\]]+@[^\s<>,;:"'()[\]]+\.[^\s<>,;:"'()[\]]+/g
const addresses = (field: string) => (field.match(ADDRESS) || []).join(',')
/** Mail programs and browsers cut a long mailto: address; past this length the message is left to be pasted. */
export const MAILTO_LIMIT = 1900

/** A mailto: link that opens the draft in the reader's mail program, and whether the message fits in it. */
export function mailto(draft: EmailDraft): { href: string; whole: boolean } {
  const query = (body: boolean) => [['cc', addresses(draft.cc)], ['bcc', addresses(draft.bcc)], ['subject', draft.subject],
    ['body', body ? draft.body.replace(/\n/g, '\r\n') : '']]
    .filter(([, value]) => value).map(([key, value]) => key + '=' + encodeURIComponent(value)).join('&')
  const href = (body: boolean) => 'mailto:' + addresses(draft.to).split(',').map(encodeURIComponent).join(',') + (query(body) ? '?' + query(body) : '')
  const whole = href(true).length <= MAILTO_LIMIT
  return { href: href(whole), whole }
}

/** The draft as text to paste anywhere: its fields, then the message. */
export function emailText(draft: EmailDraft): string {
  const head = [['To', draft.to], ['Cc', draft.cc], ['Bcc', draft.bcc], ['Subject', draft.subject]]
    .filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`)
  return [...head, ...(head.length ? [''] : []), draft.body].join('\n')
}
