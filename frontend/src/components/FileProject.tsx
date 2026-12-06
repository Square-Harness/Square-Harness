// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState } from 'react'
import { api, type FilePlacement, type PlacementChoice, type Project } from '../api'
import { Modal } from './common'
import { ProjectIcon } from './Icons'
import './FileProject.css'

/**
 * Where the conversation of a file in no project goes, asked at its first question (store._settle_notes): a new
 * project named after the file (the conversations the file comes from join it), one of the user's projects, or none.
 * Notes go into the chosen project's folder; another file stays where it is. Whatever is chosen, the conversation
 * keeps the conversations the file comes from as its context.
 */
export function FilePlacementDialog({ choice, onChoose, onCancel }: {
  choice: PlacementChoice; onChoose: (placement: FilePlacement) => void; onCancel: () => void
}) {
  const [projects, setProjects] = useState<Project[] | null>(null)
  useEffect(() => { api.projects().then((value) => setProjects(value.projects), () => setProjects([])) }, [])
  const [option, setOption] = useState<FilePlacement['placement']>('new')
  const [project, setProject] = useState('')
  useEffect(() => { if (projects?.length && !project) setProject(projects[0].id) }, [projects, project])
  const file = choice.path.split('/').pop() || choice.path
  const notes = choice.kind === 'notes'
  const from = choice.sources.map((source) => '“' + source.title + '”').join(', ')
  const many = choice.sources.length > 1
  const goes = notes ? (choice.copied ? 'The notes are copied into its folder (a conversation refers to the original, which stays where it is).'
    : 'The notes are moved into its folder.') : 'The file stays where it is, with the files beside it.'
  const kept = choice.sources.length ? ` The conversation${many ? 's' : ''} ${notes ? 'they come' : 'it comes'} from (${from}) `
    + `${many ? 'stay' : 'stays'} where ${many ? 'they are' : 'it is'}; this conversation still sees ${many ? 'their' : 'its'} saved work.` : ''
  const choose = () => onChoose(option === 'existing' ? { placement: 'existing', project } : { placement: option })
  return <Modal title={`Where does the conversation of ${file} go?`} icon={<ProjectIcon />} onClose={onCancel}>
    <p>{file} is in no project. Choose where its conversation goes; your question is sent once you have chosen.</p>
    <div className="file-project-options" role="radiogroup" aria-label="Where the conversation goes">
      <label className="file-project-option">
        <input type="radio" name="file-project" checked={option === 'new'} onChange={() => setOption('new')} />
        <span><strong>A new project, “{choice.name}”</strong>
          <span className="muted small">{goes}{choice.sources.length ? ` The conversation${many ? 's' : ''} ${notes ? 'they come' : 'it comes'} from (${from}) join${many ? '' : 's'} it.` : ''}</span></span>
      </label>
      <label className={'file-project-option' + (projects && !projects.length ? ' file-project-off' : '')}>
        <input type="radio" name="file-project" checked={option === 'existing'} disabled={!projects?.length} onChange={() => setOption('existing')} />
        <span><strong>An existing project</strong>
          {projects?.length ? <select className="text-input file-project-select" value={project} aria-label="Project"
            onChange={(event) => { setProject(event.target.value); setOption('existing') }}>
            {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select> : <span className="muted small">{projects ? 'You have no project yet.' : 'Loading your projects…'}</span>}
          <span className="muted small">{notes ? goes : 'The file stays where it is.'}{kept}</span></span>
      </label>
      <label className="file-project-option">
        <input type="radio" name="file-project" checked={option === 'none'} onChange={() => setOption('none')} />
        <span><strong>No project</strong>
          <span className="muted small">The conversation stays outside projects, and the file where it is.{kept}</span></span>
      </label>
    </div>
    <div className="modal-actions">
      <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      <button type="button" className="btn btn-primary" disabled={option === 'existing' && !project} onClick={choose}>Continue</button>
    </div>
  </Modal>
}
