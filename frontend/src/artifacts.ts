// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Artifacts of sandbox runs: files the interface shows from model or tool output.
// The server validates the run id and the file name again, and serves each type with
// headers that keep it inert (images; HTML only in a sandboxed frame; text for data).
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Nodes } from 'mdast'
import type { TranscriptItem } from './api.ts'

export type Artifact = {
  artifact_id: string
  filename: string
  mime_type: string
  url: string
  width?: number | null
  height?: number | null
  bytes?: number | null
}

const NAME = '[A-Za-z0-9][A-Za-z0-9._-]{0,63}'
const RUN = 'exp-\\d{8}-\\d{6}-[0-9a-f]{6}'
const WORKSPACE_IMAGE = new RegExp(`^(?:\\./)?\\.mathagent/experiments/(${RUN})/(${NAME}\\.(?:png|svg))$`)
const SERVED_IMAGE = new RegExp(`^/api/artifacts/${RUN}/${NAME}\\.(?:png|svg)$`)
// A chart a run saved as data: <name>.chart.json, drawn by the interface (components/Chart).
const WORKSPACE_CHART = new RegExp(`^(?:\\./)?\\.mathagent/experiments/(${RUN})/(${NAME}\\.chart\\.json)$`)
const SERVED_CHART = new RegExp(`^/api/artifacts/${RUN}/${NAME}\\.chart\\.json$`)
const WORKSPACE_FILE = new RegExp(`^(?:\\./)?\\.mathagent/experiments/(${RUN})/(${NAME})$`)
const SERVED_FILE = new RegExp(`^/api/artifacts/${RUN}/${NAME}$`)

/** The served URL of a file saved by a sandbox run. */
export const artifactUrl = (run: string, name: string) => `/api/artifacts/${encodeURIComponent(run)}/${encodeURIComponent(name)}`

/** A workspace image path such as .mathagent/experiments/<id>/figure-1.png, as a served URL; '' otherwise. */
export const experimentImage = (url: string) => {
  const match = WORKSPACE_IMAGE.exec(url)
  return match ? artifactUrl(match[1], match[2]) : SERVED_IMAGE.test(url) ? url : ''
}

/** A workspace chart path such as .mathagent/experiments/<id>/decay.chart.json, as a served URL; '' otherwise. */
export const experimentChart = (url: string) => {
  const match = WORKSPACE_CHART.exec(url)
  return match ? artifactUrl(match[1], match[2]) : SERVED_CHART.test(url) ? url : ''
}

/** Any file a sandbox run saved, named by its workspace path or its served URL, as a served URL; '' otherwise. The
 * server serves only the run's own outputs, and only types it can keep inert. */
export const experimentFile = (url: string) => {
  const match = WORKSPACE_FILE.exec(url)
  return match ? artifactUrl(match[1], match[2]) : SERVED_FILE.test(url) ? url : ''
}

/** The served URLs of the run files an answer places in its own text, with ![caption](path). */
export function placedArtifacts(text: string): Set<string> {
  const placed = new Set<string>()
  if (!text.includes('![') || !(text.includes('/experiments/') || text.includes('/api/artifacts/'))) return placed
  const visit = (node: Nodes) => {
    if (node.type === 'image') {
      const url = experimentChart(node.url) || experimentImage(node.url)
      if (url) placed.add(url)
    } else if ('children' in node) node.children.forEach(visit)
  }
  visit(fromMarkdown(text))
  return placed
}

/** How an artifact is shown. */
export const displayOf = (mime: string, filename = ''): 'image' | 'page' | 'document' | 'chart' | 'data' =>
  mime === 'image/png' || mime === 'image/svg+xml' ? 'image' : mime === 'text/html' ? 'page'
    : mime === 'application/pdf' ? 'document' : filename.endsWith('.chart.json') ? 'chart' : 'data'

export const artifactsOf = (item: TranscriptItem): Artifact[] => item.artifacts || []
