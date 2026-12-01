// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// A message the person will send, drawn as a letter: who it goes to, its subject, its text.
// Each part copies on its own, since a mail program takes them in separate boxes.
import { useMemo } from 'react'
import type { Element } from 'hast'
import { emailText, mailto, parseEmail } from '../email'
import { CopyButton } from './common'
import { ExternalIcon, MailIcon } from './Icons'
import './EmailDraft.css'

/** The text of an ```email block, from the <pre> the Markdown renderer made of it. */
export function emailFence(pre?: Element): string | undefined {
  const code = pre?.children[0]
  if (code?.type !== 'element' || code.tagName !== 'code') return
  const classes = code.properties.className
  if (Array.isArray(classes) && classes.includes('language-email')) {
    return code.children.map(child => child.type === 'text' ? child.value : '').join('')
  }
}

export function EmailDraft({ source }: { source: string }) {
  const draft = useMemo(() => parseEmail(source), [source])
  const link = useMemo(() => mailto(draft), [draft])
  const fields = ([['To', draft.to], ['Cc', draft.cc], ['Bcc', draft.bcc], ['Subject', draft.subject]] as const).filter(([, value]) => value)
  return <article className="email-draft" aria-label={'Email draft' + (draft.subject ? ': ' + draft.subject : '')}>
    <header className="email-draft-head">
      <span className="email-draft-mark"><MailIcon size={17} /></span>
      <strong>Email draft</strong>
      <span className="email-draft-actions">
        <a className="btn btn-quiet btn-small" href={link.href}
          title={link.whole ? 'Open this draft in your mail program' : 'Open a new message with the recipient and subject. The text is too long for a link: copy it.'}>
          <ExternalIcon size={14} /> Open in mail
        </a>
        <CopyButton label="Copy all" title="Copy the recipient, the subject and the message" text={() => emailText(draft)} />
      </span>
    </header>
    {fields.length > 0 && <dl className="email-draft-fields">{fields.map(([name, value]) => <div key={name}>
      <dt>{name}</dt>
      <dd className={name === 'Subject' ? 'email-draft-subject' : undefined}>{value}</dd>
      <CopyButton className="email-draft-copy" label="Copy" title={'Copy the ' + (name === 'Subject' ? 'subject' : 'address')} text={value} />
    </div>)}</dl>}
    {draft.body && <div className="email-draft-message">
      <p className="email-draft-body">{draft.body}</p>
      <CopyButton className="email-draft-copy" label="Copy" title="Copy the message" text={draft.body} />
    </div>}
  </article>
}
