// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState, type FormEvent } from 'react'
import { api, ApiError, type FolderListing } from '../api'
import { workspaceBusy } from '../concurrency'
import { count } from '../format'
import { markOwnFolderSwitch, refreshStatus, useApp } from '../store'
import { ErrorNote, Loading, Modal } from './common'
import { FilesDialog } from './FileExplorer'
import { ChevronIcon, FileIcon, FolderIcon } from './Icons'

const counts = (files: number) => files === 0 ? 'No files' : files === 1 ? '1 file' : `${count(files)} files`

export function FolderBrowser({ onClose }: { onClose: () => void }) {
  const app = useApp()
  const [path, setPath] = useState(app.status?.workspace_path || '')
  const [listing, setListing] = useState<FolderListing | null>(null)
  const [error, setError] = useState('')
  const [name, setName] = useState('')
  const [seeing, setSeeing] = useState(false)
  const busy = workspaceBusy(app.snapshot)

  useEffect(() => {
    setError('')
    api.folders(path).then(setListing, (reason: Error) => setError(reason.message))
  }, [path])

  const open = async (target: string) => {
    setError('')
    try {
      markOwnFolderSwitch()
      await api.openFolder(target)
      await refreshStatus()
      onClose()
    } catch (reason) {
      setError((reason as Error).message)
    }
  }
  const create = async (event: FormEvent) => {
    event.preventDefault()
    try {
      const created = await api.createFolder(path, name)
      setName('')
      setPath(created.path)
    } catch (reason) {
      // A name the server cannot keep comes back with one it can: offered in the field, to accept or change.
      const offered = reason instanceof ApiError ? reason.data?.suggestion : undefined
      if (typeof offered === 'string' && offered) setName(offered)
      setError((reason as Error).message)
    }
  }
  const rootName = (listing?.root || app.status?.root || '').split('/').filter(Boolean).pop() || 'root'
  const crumbs = path ? path.split('/') : []
  const isCurrent = listing && listing.path === (app.status?.workspace_path || '')
  // The folder already shown is not a place to go to: its name in the path, the active workspace and a recent
  // workspace that is this folder are drawn as text or left out, never as controls that do nothing.
  const recent = (listing ? (listing.recent.includes('') ? listing.recent : [...listing.recent, '']) : []).filter((item) => item !== path)
  const here = (label: string) => <span className="crumb crumb-here" aria-current="location">{label}</span>
  if (seeing) return <FilesDialog onClose={onClose} onBack={() => setSeeing(false)} />
  return (
    <Modal title="Select a workspace" icon={<FolderIcon />} onClose={onClose} wide>
      <p className="modal-lede">The agent will have access to the files in the active workspace.</p>
      <nav className="crumbs" aria-label="Folder path">
        {crumbs.length ? <button type="button" className="crumb" onClick={() => setPath('')}>{rootName}</button> : here(rootName)}
        {crumbs.map((part, index) => (
          <span key={index}>
            <span className="crumb-sep">/</span>
            {index === crumbs.length - 1
              ? here(listing?.project && listing.path === path ? listing.project.name : part)
              : <button type="button" className="crumb" onClick={() => setPath(crumbs.slice(0, index + 1).join('/'))}>{part}</button>}
          </span>
        ))}
      </nav>
      <ErrorNote>{error}</ErrorNote>
      {!listing && !error && <Loading />}
      {listing && (
        <>
          <div className="folder-here">
            <span className="muted">{counts(listing.files)} in this folder</span>
            {listing.holds_projects ? <span className="muted small">The file folders of your projects</span>
              : listing.project ? <span className="muted small">Files of the project <strong>{listing.project.name}</strong>{listing.project.deleted ? ' (deleted)' : ''}</span>
              : isCurrent ? <span className="folder-active">This is the active workspace</span>
              : <button type="button" className="btn btn-primary" disabled={busy} onClick={() => open(listing.path)}>Select this workspace</button>}
          </div>
          {listing.project && <p className="muted small">A project keeps its files here. {listing.project.deleted ? 'The project was deleted; its files were kept.' : 'Open the project from the conversation list to work with them; this folder cannot be selected as a workspace.'}</p>}
          {busy && <p className="busy-note">Pause all active work and cancel queued turns before selecting another workspace. Chats and jobs belong to the folder they started in.</p>}
          <ul className="folder-list">
            {listing.folders.map((folder) => (
              <li key={folder.path}>
                <button type="button" className="folder-row" onClick={() => setPath(folder.path)} title={folder.project ? folder.path : undefined}>
                  <FolderIcon size={17} />
                  <span className="folder-name">{folder.name}</span>
                  {folder.project && <span className="pill">{folder.project.deleted ? 'Deleted project' : 'Project'}</span>}
                  {folder.jobs && <span className="pill">Saved work</span>}
                  <span className="folder-count">{counts(folder.files)}</span>
                  <ChevronIcon size={15} />
                </button>
              </li>
            ))}
            {!listing.folders.length && <li className="muted small folder-empty">No subfolders here.</li>}
          </ul>
          <form className="folder-new" onSubmit={create}>
            <input className="text-input" value={name} onChange={(event) => setName(event.target.value)} placeholder="New folder name" aria-label="New folder name" />
            <button type="submit" className="btn" disabled={!name.trim()}>Create folder here</button>
          </form>
          {recent.length > 0 && (
            <div className="recent">
              <p className="detail-label">Recent workspaces</p>
              {recent.map((item) => (
                <button key={item || '.'} type="button" className="link-btn recent-item" onClick={() => setPath(item)}>{item || rootName}</button>
              ))}
            </div>
          )}
          <p className="muted small">Only folders inside {listing.root} can be selected. Hidden folders are not shown.</p>
        </>
      )}
      <div className="modal-actions folder-actions">
        <button type="button" className="btn" onClick={() => setSeeing(true)}><FileIcon size={15} /> See my files</button>
      </div>
    </Modal>
  )
}
