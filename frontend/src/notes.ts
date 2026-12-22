// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Markdown notes as the file viewer shows them: block by block (each top-level block of the file, with its lines),
// so that a block can be asked about, edited where it is double-clicked, and its task boxes ticked in the file.
// Pure functions (no React; testable with node).
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { GFM } from './mathtext'

/** One top-level block of the notes: its lines in the file (1-based, inclusive) and their text (`source`), the text
 * to render (`text`: the source with the definitions it uses), and the lines of the task items it holds, in document
 * order (the order of their check boxes on screen). */
export type NoteBlock = { start: number; end: number; source: string; text: string; kind: string; tasks: number[] }

type MdNode = { type: string; checked?: boolean | null; identifier?: string; children?: MdNode[]
  position?: { start: { line: number }; end: { line: number } } }

// The parser the renderer uses (react-markdown with GFM and math), so that blocks end where the rendering's do.
const parser = unified().use(remarkParse).use(remarkGfm, GFM).use(remarkMath)

function walk(node: MdNode, visit: (node: MdNode) => void) {
  // In the order of the text, by a stack: a call per level fails on thousands of them.
  const rest = [node]
  while (rest.length) {
    const next = rest.pop()!
    visit(next)
    for (let i = (next.children || []).length - 1; i >= 0; i--) rest.push(next.children![i])
  }
}

/**
 * The blocks of a Markdown file, from its own text: a paragraph, a heading, a whole list, a table, a code or math
 * block. Link definitions are added to every block (they show nothing) and a footnote's definition to the blocks
 * that cite it, so that each block renders alone as it would in the whole file.
 */
export function noteBlocks(text: string, offset = 0, shared: string[] = []): NoteBlock[] {
  const lines = text.split('\n')
  const tree = parser.parse(text) as MdNode
  const slice = (node: MdNode) => lines.slice(node.position!.start.line - 1, node.position!.end.line).join('\n')
  const top = (tree.children || []).filter((node) => node.position)
  const definitions = [...top.filter((node) => node.type === 'definition').map(slice), ...shared]
  const footnotes = new Map(top.filter((node) => node.type === 'footnoteDefinition').map((node) => [node.identifier || '', slice(node)]))
  const blocks: NoteBlock[] = []
  for (const node of top) {
    if (node.type === 'definition' || node.type === 'footnoteDefinition') continue
    const tasks: number[] = []
    const cited = new Set<string>()
    walk(node, (child) => {
      if (child.type === 'listItem' && typeof child.checked === 'boolean' && child.position) tasks.push(child.position.start.line)
      if (child.type === 'footnoteReference' && child.identifier) cited.add(child.identifier)
    })
    const extra = [...[...cited].map((id) => footnotes.get(id)).filter((value): value is string => !!value), ...definitions]
    const source = slice(node)
    blocks.push({ start: node.position!.start.line + offset, end: node.position!.end.line + offset, kind: node.type,
      tasks: tasks.map((line) => line + offset), source: source.replace(/\r$/gm, ''), text: [source, ...extra].join('\n\n') })
  }
  return blocks
}

/** The link definitions of the notes (they show nothing, and any block may use them). */
function definitionsOf(text: string): string[] {
  const lines = text.split('\n')
  const tree = parser.parse(text) as MdNode
  return (tree.children || []).filter((node) => node.type === 'definition' && node.position)
    .map((node) => lines.slice(node.position!.start.line - 1, node.position!.end.line).join('\n'))
}

/**
 * The notes around a block being edited in place (its lines `start`–`end` of `text`): the blocks before it, its
 * source, and the blocks after it (their lines in the whole text). Each side is parsed alone, so that what is being
 * typed in the block (a code fence not closed yet) never swallows the rest of the notes; the link definitions of the
 * whole notes still apply on both sides.
 */
export function blocksAround(text: string, start: number, end: number): { before: NoteBlock[]; source: string; after: NoteBlock[] } {
  const lines = text.split('\n')
  const definitions = definitionsOf([...lines.slice(0, start - 1), ...lines.slice(end)].join('\n'))
  return {
    before: noteBlocks(lines.slice(0, start - 1).join('\n'), 0, definitions),
    source: lines.slice(start - 1, end).join('\n'),
    after: noteBlocks(lines.slice(end).join('\n'), end, definitions),
  }
}

/** The notes with lines `start`–`end` replaced by `source`, and the lines it now takes (`end`). */
export function replaceBlock(text: string, start: number, end: number, source: string): { text: string; end: number } {
  const lines = text.split('\n')
  const block = source.split('\n')
  return { text: [...lines.slice(0, start - 1), ...block, ...lines.slice(end)].join('\n'), end: start + block.length - 1 }
}

const TASK = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])(\])/

/** The notes with the task box of line `line` ticked, or unticked when it was; the same text when that line holds no
 * task box. */
export function toggleTask(text: string, line: number): string {
  const lines = text.split('\n')
  const current = lines[line - 1]
  if (current === undefined || !TASK.test(current)) return text
  lines[line - 1] = current.replace(TASK, (_match, open: string, mark: string, close: string) => open + (mark === ' ' ? 'x' : ' ') + close)
  return lines.join('\n')
}

/** The line of a block nearest to a point at `fraction` (0 to 1) of its height: where a double-click opens the editor. */
export function lineAt(block: NoteBlock, fraction: number): number {
  const clamped = Math.min(1, Math.max(0, fraction))
  return block.start + Math.round(clamped * (block.end - block.start))
}
