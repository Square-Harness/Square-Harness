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
const HEADER = /^\s*([\p{L}]{1,14})\s*:\s*(.*)$/u

/** The fields and the message of an email block; a block with no header lines is all message. */
export function parseEmail(source: string): EmailDraft {
  const draft: EmailDraft = { to: '', cc: '', bcc: '', subject: '', body: '' }
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  let index = 0
  while (index < lines.length && !lines[index].trim()) index++
  const headerStart = index
  for (; index < lines.length; index++) {
    // A model sometimes emphasizes the label as **To:** or **To**:. Keep the value literal.
    const line = lines[index].replace(/^\s*\*\*([\p{L}]{1,14})(?:\s*:\*\*|\*\*\s*:)/u, '$1:')
    const match = HEADER.exec(line)
    const field = match && FIELDS.find(([, names]) => names.test(match[1]))?.[0]
    if (!match || !field || draft[field]) break
    draft[field] = match[2].trim()
  }
  if (index === headerStart) index = 0
  else if (!lines[index]?.trim()) index++
  draft.body = lines.slice(index).join('\n')
  return draft
}

// Take whole mailboxes. A name or an unsupported address stays visible for the reader to handle.
const ATOM = /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~-]+$/u
const QUOTED_LOCAL = /^"(?:[^"\\\u0000-\u001f\u007f]|\\[^\u0000-\u001f\u007f])*"$/u
const DOMAIN_LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?$/u

function mailbox(contact: string): string | undefined {
  const address = (/^[^<>]*<([^<>]+)>$/u.exec(contact)?.[1] ?? contact).trim()
  const at = address.lastIndexOf('@')
  if (at < 1) return
  const local = address.slice(0, at), domain = address.slice(at + 1)
  if ((local.split('.').every(part => ATOM.test(part)) || QUOTED_LOCAL.test(local))
      && domain.split('.').every(part => DOMAIN_LABEL.test(part))) return address
}

function addresses(field: string) {
  const result: string[] = []
  let incomplete = false
  let quoted = false, start = 0
  // Quoted display names and quoted local parts may contain commas.
  for (let i = 0; i <= field.length; i++) {
    const ch = field[i]
    if (i === field.length || (!quoted && (ch === ',' || ch === ';'))) {
      const contact = field.slice(start, i).trim()
      if (contact) {
        const address = mailbox(contact)
        if (address) result.push(address)
        else incomplete = true
      }
      start = i + 1
    } else if (ch === '\\' && quoted && i + 1 < field.length) i++
    else if (ch === '"') quoted = !quoted
  }
  return { values: result, incomplete }
}

/** Some mail programs truncate long links; a draft that does not fit remains available to copy. */
export const MAILTO_LIMIT = 1900
const encode = (value: string) => encodeURIComponent(value.replace(/[\uD800-\uDFFF]/gu, '\uFFFD'))

export function mailto(draft: EmailDraft) {
  const to = addresses(draft.to), cc = addresses(draft.cc), bcc = addresses(draft.bcc)
  const incompleteRecipients = to.incomplete || cc.incomplete || bcc.incomplete
  const path = 'mailto:' + to.values.map(value => encode(value).replace(/%40/g, '@')).join(',')
  const headers = [['cc', cc.values.join(',')], ['bcc', bcc.values.join(',')], ['subject', draft.subject]]
    .filter(([, value]) => value).map(([key, value]) => key + '=' + encode(value)).join('&')
  const base = path + (headers ? '?' + headers : '')
  if (base.length > MAILTO_LIMIT) return { href: 'mailto:', whole: false, incompleteRecipients }
  if (!draft.body) return { href: base, whole: true, incompleteRecipients }
  if (draft.body.length <= MAILTO_LIMIT) {
    const full = base + (headers ? '&' : '?') + 'body=' + encode(draft.body.replace(/\n/g, '\r\n'))
    if (full.length <= MAILTO_LIMIT) return { href: full, whole: true, incompleteRecipients }
  }
  return { href: base, whole: false, incompleteRecipients }
}

/** The draft as text to paste anywhere: its fields, then the message. */
export function emailText(draft: EmailDraft): string {
  const head = [['To', draft.to], ['Cc', draft.cc], ['Bcc', draft.bcc], ['Subject', draft.subject]]
    .filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`)
  return [...head, ...(head.length ? [''] : []), draft.body].join('\n')
}
