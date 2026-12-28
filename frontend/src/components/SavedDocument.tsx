// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What a Document, a TikZ Figure or a Revision left in the folder, read on the worker's page. The buttons in the
// page's head open the same file in the file viewer, where it is edited.
import { api, type TranscriptItem } from '../api'
import { folderOf } from '../links'
import { useApp, useTick } from '../store'
import { useLoad } from './common'
import { CodeView } from './CodeEditor'
import { RevisionDiff } from './Changes'
import { Markdown } from './Markdown'
import { PdfPicture, PdfView } from './PdfView'

export function SavedDocument({ chat, outputs }: { chat: string; outputs: NonNullable<TranscriptItem['outputs']> }) {
  if (outputs.revision && outputs.diff) return <RevisionDiff chat={chat} revision={outputs.revision} />
  return outputs.document ? <FolderFile document={outputs.document} pdf={typeof outputs.pdf === 'string' ? outputs.pdf : null} /> : null
}

/** A document of the folder (full paths) and its PDF, when it is still the one made from this source: a card records its
 * path only, and another PDF may have taken its place, or another program changed the source (`unlinked`). Reading
 * compiles nothing: `outdated` when the source was changed since. */
async function folderFile(document: string, pdf: string | null) {
  const file = await api.viewFile(document)
  const built = pdf && file.pair === pdf ? await api.viewFile(pdf).catch(() => null) : null
  // The PDF could have been replaced between the two reads. Pin the
  // digest only when that second read still links back to this source.
  const linked = built?.sha256 && built.pair === file.path
    ? { path: built.path, sha: built.sha256, outdated: !!built.pair_outdated } : null
  return { file, pdf: linked, unlinked: !!pdf && !linked }
}

/** The paths of an output, from the interface's root. */
const useFolder = () => {
  const folder = useApp().status?.workspace_path
  return folder ? folder + '/' : ''
}

const OUTDATED = 'Its source, or a file it reads, was changed after this PDF was made: compile it to see the change.'
const UNLINKED = 'Its PDF is not shown here: it may no longer be the one made from this source. Compile the source to see it.'

/** A figure drawn in TikZ, seen on its card. */
export function DrawnFigure({ outputs, onOpen }: { outputs: NonNullable<TranscriptItem['outputs']>; onOpen: () => void }) {
  const prefix = useFolder()
  const tick = useTick('files')
  const { document, pdf } = outputs
  const { data } = useLoad(() => document && typeof pdf === 'string' ? folderFile(prefix + document, prefix + pdf) : Promise.resolve(null), [prefix, document, pdf], tick)
  return data && <>
    {data.pdf && <PdfPicture path={data.pdf.path} sha256={data.pdf.sha} label={`Open the figure ${pdf}`} onOpen={onOpen} />}
    {(data.pdf?.outdated || data.unlinked) && <p className="sk-quiet">{data.unlinked ? UNLINKED : OUTDATED}</p>}
  </>
}

function FolderFile({ document, pdf }: { document: string; pdf: string | null }) {
  const prefix = useFolder()
  const tick = useTick('files')
  const { data, error } = useLoad(() => folderFile(prefix + document, pdf && prefix + pdf), [prefix, document, pdf], tick)
  if (error) return <p className="sk-quiet">{error}</p>
  if (!data) return <p className="sk-quiet">Loading the document…</p>
  const { file } = data
  return <>
    <p className="sk-quiet">The file as it is now in your folder.{data.unlinked ? ' ' + UNLINKED : data.pdf?.outdated && ' ' + OUTDATED}</p>
    {data.pdf && <div className="writeup-pdf"><PdfView path={data.pdf.path} sha256={data.pdf.sha} name={pdf!} version={data.pdf.sha} /></div>}
    {file.text !== undefined && (file.kind === 'markdown' ? <Markdown mathProse linkBase={folderOf(file.path)}>{file.text}</Markdown> : <CodeView name={file.name} text={file.text} />)}
  </>
}
