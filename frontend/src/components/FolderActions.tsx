// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the user can do to an item of the linked folder (FolderPanel): its menu, and the field for a name. The buttons and
// the field carry what the desktop bridge signs on a real gesture (data-square-act, data-square-name in
// command_bridge.js): a click here only says what is asked, and the native part or Enter in the field does it.

import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent } from 'react'
import { linkedKey } from '../router'

export type FolderAct = 'create_file' | 'create_folder' | 'rename' | 'move' | 'trash'
const LABELS: Record<FolderAct, string> = { create_file: 'New file', create_folder: 'New folder', rename: 'Rename', move: 'Move…', trash: 'Move to Trash' }
const INSIDE: FolderAct[] = ['create_file', 'create_folder'], ITSELF: FolderAct[] = ['rename', 'move', 'trash']

/** The menu of the item `path`, a folder or not; '' is the linked folder itself. Opens under `from`. */
export function ItemMenu({ folder, path, tree, from, onAct, onClose }: {
  folder: string; path: string; tree: boolean; from: HTMLElement
  /** Called in the click itself. */
  onAct: (act: FolderAct) => void; onClose: (focus: boolean) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = box.current!, frame = menu.offsetParent!.getBoundingClientRect(), at = from.getBoundingClientRect()
    const below = at.bottom - frame.top + 2, above = at.top - frame.top - menu.offsetHeight - 2
    menu.style.top = `${below + menu.offsetHeight > frame.height && above > 0 ? above : below}px`
    menu.style.left = `${Math.max(4, Math.min(at.right - frame.left - menu.offsetWidth, frame.width - menu.offsetWidth - 4))}px`
    menu.querySelector('button')!.focus({ preventScroll: true })
  }, [from])
  useEffect(() => {
    const away = (event: PointerEvent) => { const target = event.target as Node; if (!box.current?.contains(target) && !from.contains(target)) onClose(false) }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  })
  const keys = (event: KeyboardEvent) => {
    const all = [...box.current!.querySelectorAll('button')], here = all.indexOf(document.activeElement as HTMLButtonElement)
    const to = { ArrowDown: (here + 1) % all.length, ArrowUp: (here + all.length - 1) % all.length, Home: 0, End: all.length - 1 }[event.key]
    if (event.key === 'Escape' || event.key === 'Tab') onClose(true)
    else if (to !== undefined) all[to].focus()
    else return
    event.preventDefault(); event.stopPropagation()
  }
  return <div ref={box} className="explorer-menu" role="menu" aria-label={path || 'The linked folder'} onKeyDown={keys}>
    {[...tree ? INSIDE : [], ...path ? ITSELF : []].map((act) => <button key={act} type="button" role="menuitem" tabIndex={-1}
      data-square-act={act} data-square-at={linkedKey(folder, path)} onClick={() => onAct(act)}>{LABELS[act]}</button>)}
  </div>
}

/** The field for a name. `onEnter` is called in the key press itself. */
export function NameField({ act, value, error, busy, depth, onEnter, onCancel }: {
  act: FolderAct; value: string; error: string; busy: boolean; depth: number; onEnter: (typed: string) => void; onCancel: (focus: boolean) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    const field = input.current!, name = value.lastIndexOf('/') + 1, dot = value.lastIndexOf('.')
    field.scrollIntoView({ block: 'nearest' }); field.focus({ preventScroll: true })
    field.setSelectionRange(act === 'move' ? 0 : name, dot > name && act !== 'move' ? dot : value.length)
  }, [])
  return <div className="explorer-naming" role="none" style={{ '--depth': depth } as CSSProperties}>
    <input ref={input} type="text" data-square-name defaultValue={value} readOnly={busy} spellCheck={false} autoComplete="off" autoCapitalize="off"
      aria-label={act === 'move' ? 'New place in the folder' : act === 'rename' ? 'New name' : act === 'create_folder' ? 'Folder name' : 'File name'}
      aria-invalid={!!error} placeholder={act === 'create_folder' ? 'Folder name' : act === 'create_file' ? 'File name' : undefined}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Enter') { if (!busy) onEnter(event.currentTarget.value) }
        else if (event.key === 'Escape') onCancel(true)
        else return
        event.preventDefault(); event.stopPropagation()
      }}
      // Left for something else in the page, it closes. Left for another application, it waits.
      onBlur={(event) => { if (!busy && document.activeElement !== event.currentTarget) onCancel(false) }} />
    {act === 'move' && !error && <p>A path in the folder, such as sections/notes.md</p>}
    {error && <p className="explorer-refused" role="alert">{error}</p>}
  </div>
}
