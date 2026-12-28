// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the user can do to an item of the linked folder (FolderPanel): its menu, and the field for a name. The buttons and
// the field carry what the desktop bridge signs on a real gesture (data-square-act, data-square-name in
// command_bridge.js): a click here only says what is asked, and the native part or Enter in the field does it. Only
// showing an item in the file manager is done by the click. `Move…` opens a list of folders (FolderPanel).

import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { folderAct } from '../folder'
import { linkedKey } from '../router'
import { MAC } from '../shortcuts'

export type FolderAct = 'create_file' | 'create_folder' | 'rename' | 'move' | 'reveal' | 'trash'
const LABELS: Record<FolderAct, string> = { create_file: 'New file', create_folder: 'New folder', rename: 'Rename', move: 'Move…',
  reveal: MAC ? 'Show in Finder' : /^Win/.test(navigator.platform) ? 'Show in File Explorer' : 'Show in file manager', trash: 'Move to Trash' }
const INSIDE: FolderAct[] = ['create_file', 'create_folder'], ITSELF: FolderAct[] = ['rename', 'move', 'reveal', 'trash']

/** A menu over the list, under `from`. */
export function Menu({ from, label, onClose, children }: { from: HTMLElement; label: string; onClose: (focus: boolean) => void; children: ReactNode }) {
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
  return <div ref={box} className="explorer-menu" role="menu" aria-label={label} onKeyDown={keys}>{children}</div>
}

/** The menu of the item `path`, a folder or not; '' is the linked folder itself. Opens under `from`. `into`: only what
 * can be created there, under this folder's name. `fixed`: an item that Square does not change. */
export function ItemMenu({ folder, path, tree, into, fixed, apart, from, onAct, onClose }: {
  folder: string; path: string; tree: boolean; into?: string; fixed?: boolean; from: HTMLElement
  /** Another repository: items are created in it, and it stays where it is. */
  apart?: boolean
  /** Called in the click itself. */
  onAct: (act: FolderAct) => void; onClose: (focus: boolean) => void
}) {
  return <Menu from={from} label={path || 'The linked folder'} onClose={onClose}>
    {into !== undefined && <p role="presentation">In {into}</p>}
    {(fixed ? ['reveal' as const] : [...tree ? INSIDE : [], ...path && into === undefined ? apart ? ['reveal' as const] : ITSELF : []]).map((act) => <button key={act} type="button" role="menuitem" tabIndex={-1}
      {...act !== 'move' && { 'data-square-act': act, 'data-square-at': linkedKey(folder, path) }} onClick={() => onAct(act)}>{LABELS[act]}</button>)}
  </Menu>
}

export const NOT_LINKED = 'Not linked: the Assistant’s file tools can’t open this file'
/** Link to the conversation a repository that is inside its linked folder, in one click. The bridge takes it from the
 * button, and the native part checks that it is a repository there. Unsaved text left behind is the only question. */
export function LinkButton({ folder, path, tabIndex, onFail }: { folder: string; path: string; tabIndex?: number; onFail?: (reason: unknown) => void }) {
  const name = path.split('/').pop()
  return <button type="button" className="btn btn-small folder-link" tabIndex={tabIndex} data-square-act="link" data-square-at={linkedKey(folder, path)}
    aria-label={'Link ' + name} title={`Link ${name} to this conversation, in place of the folder linked now`}
    onClick={() => { folderAct().catch((reason) => onFail?.(reason)) }}>Link</button>
}

/** The field for a name. `onEnter` is called in the key press itself. */
export function NameField({ act, value, error, busy, depth, onEnter, onCancel }: {
  act: FolderAct; value: string; error: string; busy: boolean; depth: number; onEnter: (typed: string) => void; onCancel: (focus: boolean) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    const field = input.current!, name = value.lastIndexOf('/') + 1, dot = value.lastIndexOf('.')
    field.scrollIntoView({ block: 'nearest' }); field.focus({ preventScroll: true })
    field.setSelectionRange(name, dot > name ? dot : value.length)
  }, [])
  return <div className="explorer-naming" role="none" style={{ '--depth': depth } as CSSProperties}>
    <input ref={input} type="text" data-square-name defaultValue={value} readOnly={busy} spellCheck={false} autoComplete="off" autoCapitalize="off"
      aria-label={act === 'rename' ? 'New name' : act === 'create_folder' ? 'Folder name' : 'File name'}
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
    {error && <p className="explorer-refused" role="alert">{error}</p>}
  </div>
}
