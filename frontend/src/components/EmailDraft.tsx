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
    // Markdown appends a newline to the rendered code node.
    return code.children.map(child => child.type === 'text' ? child.value : '').join('').replace(/\n$/, '')
  }
}

export function EmailDraft({ source, live = false }: { source: string; live?: boolean }) {
  const draft = useMemo(() => parseEmail(source), [source])
  const link = useMemo(() => live ? null : mailto(draft), [draft, live])
  const fields = ([['To', draft.to], ['Cc', draft.cc], ['Bcc', draft.bcc], ['Subject', draft.subject]] as const).filter(([, value]) => value)
  const blank = link && !link.whole && link.href === 'mailto:'
  return <article className="email-draft" aria-label={'Email draft' + (draft.subject ? ': ' + draft.subject : '')}>
    <header className="email-draft-head" data-unquoted>
      <span className="email-draft-mark"><MailIcon size={17} /></span>
      <strong>Email draft</strong>
      {link && <span className="email-draft-actions">
        <a className="btn btn-quiet btn-small" href={link.href}
          title="Open a draft in your mail program">
          <ExternalIcon size={14} /> {blank ? 'Open blank email' : 'Open in mail'}
        </a>
        <CopyButton label="Copy all" title="Copy the recipient, the subject and the message" text={() => emailText(draft)} />
      </span>}
    </header>
    {link && (!link.whole || link.incompleteRecipients) && <p className="email-draft-note" data-unquoted>
      {blank ? 'This draft is too long for a mail link. Use Copy all and paste it into a new message.'
        : [!link.whole && 'The message is too long for a mail link. Copy its text into your mail program.',
          link.incompleteRecipients && 'Add the remaining recipient addresses in your mail program.'].filter(Boolean).join(' ')}
    </p>}
    {fields.length > 0 && <dl className="email-draft-fields">{fields.map(([name, value]) => <div key={name}>
      <dt>{name}</dt>
      <dd className={name === 'Subject' ? 'email-draft-subject' : undefined}>{value}</dd>
      {link && <CopyButton className="email-draft-copy" label="Copy" title={'Copy ' + name} text={value} />}
    </div>)}</dl>}
    {draft.body && <div className="email-draft-message">
      <p className="email-draft-body">{draft.body}</p>
      {link && <CopyButton className="email-draft-copy" label="Copy" title="Copy the message" text={draft.body} />}
    </div>}
  </article>
}
