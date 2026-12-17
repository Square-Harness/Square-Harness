// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { openFile } from '../router'
import { useApp } from '../store'
import { FileIcon } from './Icons'

/** The conversation whose replies are drawn below: their code blocks get Create file (Markdown.tsx). None elsewhere
 * (the user's own messages, notes, previews), where a block stays as it is. */
export const BlockFileChat = createContext<string | null>(null)

/** The extension of a block's language, as its fence names it (```python, ```tex, ```cpp...): a few language names
 * whose usual extension differs, otherwise the name itself when it looks like an extension, otherwise .txt. */
const EXTENSION: Record<string, string> = {
  python: 'py', python3: 'py', latex: 'tex', markdown: 'md', javascript: 'js', typescript: 'ts', bash: 'sh',
  shell: 'sh', zsh: 'sh', console: 'sh', julia: 'jl', rust: 'rs', 'c++': 'cpp', 'c#': 'cs', csharp: 'cs',
  ruby: 'rb', haskell: 'hs', kotlin: 'kt', bibtex: 'bib', text: 'txt', plaintext: 'txt', plain: 'txt',
}
export function blockExtension(fence: string | null) {
  const name = (fence || '').toLowerCase()
  return EXTENSION[name] ?? (/^[a-z0-9]{1,6}$/.test(name) ? name : 'txt')
}

/** A name for a new file: the conversation's title in ASCII letters, digits and dashes (as a Document names its file),
 * with the block's extension. */
function proposedName(title: string, fence: string | null) {
  const stem = title.normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '')
  return (stem || 'snippet') + '.' + blockExtension(fence)
}

/**
 * Create file, beside Copy on a code block of a reply: a field with a proposed name (the stem selected, to type
 * another); Enter saves the block as a new file of the conversation's folder, which then opens in the viewer to be
 * edited and iterated on like any file. The server never overwrites a file: a name taken gets -2, -3...
 */
export function CreateFile({ text, fence }: { text: () => string; fence: string | null }) {
  const chat = useContext(BlockFileChat)
  const app = useApp()
  const [name, setName] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const input = field.current
    if (name === null || !input || document.activeElement === input) return
    input.focus()
    const dot = input.value.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
  }, [name])
  if (!chat) return null
  const start = () => {
    setError('')
    setName(proposedName(app.chats?.find((item) => item.id === chat)?.title || '', fence))
  }
  const create = async () => {
    if (!name?.trim() || busy) return
    setBusy(true); setError('')
    try {
      const { path } = await api.blockFile(chat, name.trim(), text())
      setName(null)
      openFile(path)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (name === null) {
    return <button type="button" className="btn btn-quiet btn-small copy-btn code-create" title="Save this block as a new file of the folder, to open and edit it"
      onClick={start}><FileIcon size={14} /><span>Create file</span></button>
  }
  return <form className="code-create-form" onSubmit={(event) => { event.preventDefault(); void create() }}>
    <input ref={field} className="code-create-name" value={name} disabled={busy} aria-label="Name of the new file" spellCheck={false}
      onChange={(event) => setName(event.target.value)}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setName(null); setError('') } }} />
    <button type="submit" className="btn btn-small btn-primary" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create'}</button>
    <button type="button" className="btn btn-quiet btn-small" disabled={busy} onClick={() => { setName(null); setError('') }}>Cancel</button>
    {error && <span className="code-create-error" role="alert">{error}</span>}
  </form>
}
