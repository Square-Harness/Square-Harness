// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Pure text preparation for typeset mathematics (no React; testable with node).

import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type { Nodes } from 'mdast'

/** GitHub Markdown as texts written in Markdown and LaTeX are read, by every renderer and parser of them: only ~~text~~
 * strikes text through. With a single ~ as well, two LaTeX ties in a paragraph (Lemma~\ref{a} … Theorem~\ref{b}) struck
 * out everything between them. */
export const GFM = { singleTilde: false }

// Use the same Markdown grammar as the renderer. A shorter fence inside an example
// is part of the code, and a backslash inserted into a bare link changes its URL.
const parser = unified().use(remarkParse).use(remarkGfm, GFM).use(remarkMath)
function literalRanges(text: string) {
  const ranges: NonNullable<Nodes['position']>[] = []
  // By a stack, in the order of the text: a call per level fails on thousands of them.
  const rest: Nodes[] = [parser.parse(text)]
  while (rest.length) {
    const node = rest.pop()!, pos = node.position
    if (pos && (node.type === 'code' || node.type === 'inlineCode' ||
      (node.type === 'link' && text[pos.start.offset!] !== '['))) ranges.push(pos)
    else if ('children' in node) for (let i = node.children.length - 1; i >= 0; i--) rest.push(node.children[i])
  }
  return ranges
}

// Alternate prose with untouched spans. Ordinary prose and formulas need no extra Markdown pass.
function literalParts(text: string, links = false): string[] {
  if (!/`|~~~/.test(text) && !(links && /:\/\/|www\.|@/i.test(text))) return [text]
  const parts: string[] = []
  let from = 0
  for (const { start, end } of literalRanges(text)) {
    parts.push(text.slice(from, start.offset), text.slice(start.offset, end.offset))
    from = end.offset!
  }
  parts.push(text.slice(from))
  return parts
}

/** Lines on which the start of a new section or a blank line may itself be example code. */
function codeLines(text: string): boolean[] {
  const lines: boolean[] = []
  if (/```|~~~/.test(text)) {
    for (const { start, end } of literalRanges(text)) {
      if (start.line === end.line) continue
      for (let i = start.line - 1; i < end.line; i++) lines[i] = true
    }
  }
  return lines
}

const DISPLAY_ENV = /(^|\n)([ \t]*)(\\begin\{(equation|align|gather|multline|flalign|alignat)(\*?)\}[\s\S]*?\\end\{\4\5\})/g
const THEOREM = 'theorem|lemma|proposition|corollary|definition|remark|example|claim|conjecture|assumption|hypothesis'
// Cross-references become placeholders while equations are numbered, then resolve:
// \uE000 in prose, \uE002 inside mathematics, both closed by \uE001.
const PROSE_REF = '\uE000', MATH_REF = '\uE002', REF_END = '\uE001'

const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)
const references = (text: string, open: string) =>
  text.replace(/\\(eq)?ref\{([^{}\n]*)\}/g, (_m, eq: string | undefined, label: string) => `${open}${eq ? 'eq' : 'ref'}:${label}${REF_END}`)

/** Text-mode LaTeX that models often emit in prose, outside math. */
function prose(text: string): string {
  return references(text
    .replace(/\\textbf\{([^{}\n]*)\}/g, '**$1**')
    .replace(/\\(?:emph|textit)\{([^{}\n]*)\}/g, '*$1*')
    .replace(/\\label\{[^{}\n]*\}/g, ''), PROSE_REF)
}

/** LaTeX's optional argument starting at `at`, as LaTeX reads it: from [ to the first ] outside braces, within one
 * paragraph. A ] inside a formula ([Bound on $[0,T]$]) does not end it either, so the formula stays whole. One group
 * around the whole of it only protects its brackets and is not shown. */
function optionalArgument(text: string, at: number): { value: string; end: number } | null {
  while (text[at] === ' ' || text[at] === '\t') at++
  if (text[at] !== '[') return null
  let depth = 0
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') i++
    else if (c === '$') {
      const delimiter = text[i + 1] === '$' ? '$$' : '$'
      const close = text.indexOf(delimiter, i + delimiter.length)
      if (close > 0 && !/\n[ \t]*\n/.test(text.slice(i, close))) i = close + delimiter.length - 1
    } else if (c === '{') depth++
    else if (c === '}' && --depth < 0) return null
    else if (c === ']' && !depth) {
      const value = text.slice(at + 1, i).trim()
      return { value: oneGroup(value) ? value.slice(1, -1) : value, end: i + 1 }
    } else if (c === '\n' && /^\n[ \t]*\n/.test(text.slice(i, i + 80))) return null
  }
  return null
}

/** The text is a single {…} group: its first brace closes at its end. */
function oneGroup(text: string): boolean {
  if (!text.startsWith('{')) return false
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '{') depth++
    else if (text[i] === '}' && !--depth) return i === text.length - 1
  }
  return false
}

const BEGIN_THEOREM = new RegExp(`\\\\begin\\{(${THEOREM}|proof)\\*?\\}`, 'g')
const END_THEOREM = new RegExp(`\\\\end\\{(${THEOREM}|proof)\\*?\\}`, 'g')

/** A theorem-like statement or a proof as LaTeX sets it: its heading, with its name in parentheses. This runs before
 * mathematics is set apart, since a name can hold some ([Bound on $\|u\|$]). Starred (unnumbered) forms read alike. */
function theoremHeadings(text: string): string {
  if (!text.includes('\\begin{') && !text.includes('\\end{')) return text
  let out = '', last = 0
  for (const match of text.matchAll(BEGIN_THEOREM)) {
    if (match.index < last) continue
    const env = match[1], open = match.index + match[0].length
    const name = optionalArgument(text, open)
    out += text.slice(last, match.index) + (env === 'proof' ? `*${name?.value || 'Proof'}.* `
      : `**${capitalize(env)}${name?.value ? ` (${name.value})` : ''}.** `)
    last = name ? name.end : open
  }
  return (out + text.slice(last)).replace(END_THEOREM, (_m, env: string) => (env === 'proof' ? ' ∎' : ''))
}

// Addresses and link destinations, where text is never changed.
// An address starts as GitHub Markdown reads one: with its scheme, or with www.
const ADDRESS = /https?:\/\/\S+|(?<![\p{L}\p{N}])www\.\S+|\]\([^\n)]*\)/iu.source
const ADDRESSES = new RegExp(`(${ADDRESS})`, 'iu')
const TIE_BEFORE = /[\p{L}\p{N}.,;:)\]}]/u, TIE_AFTER = /[\p{L}\p{N}\\$(]/u

/** LaTeX's tie: a ~ that joins a word to the next word, number, command or formula (Lemma~\ref{a}, of~$f$, Fig.~2)
 * is a space the line does not break at. `mathBefore` and `mathAfter`: a formula touches the start or the end of this
 * prose. A ~ that stands on its own (~10 ms, (~5)) or is escaped, doubled or inside an address is kept. */
function ties(text: string, mathBefore: boolean, mathAfter: boolean): string {
  if (!text.includes('~')) return text
  const parts = text.split(ADDRESSES)
  return parts.map((part, index) => index % 2 ? part : part.replace(/(?<![\\~])~(?!~)/g, (tilde, at: number) => {
    const joinsBefore = at ? TIE_BEFORE.test(part[at - 1]) : index === 0 && mathBefore
    const joinsAfter = at + 1 < part.length ? TIE_AFTER.test(part[at + 1]) : index === parts.length - 1 && mathAfter
    return joinsBefore && joinsAfter ? '\u00A0' : tilde
  })).join('')
}

// Some saved planner fields mix prose with undelimited notation such as λ_{n+1} or C_{p^2}.
// Recognize individual indexed symbols and operators only. Keep identifiers,
// destinations, literal code and existing mathematical spans as supplied.
const SCRIPT_CHARS = 'a-zA-Z0-9α-ωΑ-Ω+−=<>≤≥ ,-'
const SCRIPTED_SYMBOL = new RegExp(`(?<![\\p{L}\\p{N}_/\\\\])((?:inf|sup|lim|max|min|[a-zA-Zα-ωΑ-Ω∫∑∏])(?:[_^](?:\\{(?:[${SCRIPT_CHARS}]|[_^](?:[a-zA-Z0-9]|\\{[${SCRIPT_CHARS}]{1,20}\\})){1,35}\\}|[a-zA-Z0-9α-ωΑ-Ω])){1,2})(?![\\p{L}\\p{N}_/]|\\.[a-zA-Z])`, 'gu')
const OPERATORS: Record<string, string> = { '∫': '\\int', '∑': '\\sum', '∏': '\\prod' }
function typesetSymbols(text: string): string {
  return text.split(ADDRESSES).map((part, index) => index % 2 ? part :
    part.replace(SCRIPTED_SYMBOL, (_, token: string) => {
      const tex = token.replace(/^(inf|sup|lim|max|min)/, '\\$1').replace(/^[∫∑∏]/, (symbol) => OPERATORS[symbol] + ' ')
        .replaceAll('−', '-').replaceAll('≥', '\\ge ').replaceAll('≤', '\\le ')
      return '$' + tex + '$'
    })).join('')
}

// -- equation numbers ----------------------------------------------------------------

type Numbering = { count: number; labels: Map<string, string> }
const LABEL = /\\label\{([^{}\n]*)\}/g
const TAG = /\\tag\*?\{([^{}\n]*)\}/
// KaTeX numbers rows with a page-wide CSS counter and has no multline or flalign:
// number each message's equations here, in starred environments with explicit tags.
const STARRED: Record<string, string> = { equation: 'equation*', align: 'align*', gather: 'gather*', alignat: 'alignat*', multline: 'gather*', flalign: 'align*' }
const NUMBERED_ENV = /\\begin\{(equation|align|gather|multline|flalign|alignat)(\*?)\}(\{\d+\})?([\s\S]*?)\\end\{\1\2\}/g

/** Split an environment body at its top-level row breaks (\\), not inside braces or inner environments. */
function rows(body: string): string[] {
  const out: string[] = []
  let depth = 0, start = 0
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '\\') {
      if (body.startsWith('\\begin{', i)) depth++
      else if (body.startsWith('\\end{', i)) depth--
      else if (body[i + 1] === '\\' && depth === 0) { out.push(body.slice(start, i)); start = i + 2 }
      i++
    } else if (c === '{') depth++
    else if (c === '}') depth--
  }
  out.push(body.slice(start))
  return out
}

/** One numbered unit (a row, or a whole equation): its own tag, the next number, or none. */
function tagUnit(unit: string, numbered: boolean, state: Numbering): string {
  const labels = [...unit.matchAll(LABEL)].map((match) => match[1])
  let text = unit.replace(LABEL, '')
  const explicit = text.match(TAG)
  const off = /\\(?:nonumber|notag)\b/.test(text)
  text = text.replace(/\\(?:nonumber|notag)\b/g, '')
  let tag: string | null = explicit ? explicit[1] : null
  if (!explicit && numbered && !off && text.trim()) {
    tag = String(++state.count)
    text = text.replace(/\s*$/, (space) => ` \\tag{${tag}}${space}`)
  }
  if (tag !== null) for (const label of labels) state.labels.set(label, tag)
  return text
}

function numberDisplay(body: string, state: Numbering): string {
  let found = false
  body = body.replace(NUMBERED_ENV, (_m, env: string, star: string, columns: string | undefined, inner: string) => {
    found = true
    const numbered = !star
    const perRow = env !== 'equation' && env !== 'multline'
    const content = perRow ? rows(inner).map((row) => tagUnit(row, numbered, state)).join('\\\\')
      : env === 'multline' ? (() => { const parts = rows(inner); const last = parts.length - 1
        return parts.map((row, index) => tagUnit(row, numbered && index === last, state)).join('\\\\') })()
      : tagUnit(inner, numbered, state)
    return `\\begin{${STARRED[env]}}${columns || ''}${content}\\end{${STARRED[env]}}`
  })
  // A labelled display outside any numbered environment is numbered so that \eqref can point to it.
  return !found && /\\label\{/.test(body) ? tagUnit(body, true, state) : body.replace(LABEL, '')
}

/** Inline mathematics cannot carry \tag or \label: move a tag after the formula as text. */
function inlineMath(body: string, display: boolean): string {
  const tag = body.match(TAG)
  const tex = body.replace(LABEL, '').replace(new RegExp(TAG.source, 'g'), '').trim()
  return `$${display ? '\\displaystyle ' : ''}${references(tex, MATH_REF)}$${tag ? ` (${tag[1]})` : ''}`
}

// -- dollar delimiters ------------------------------------------------------------------

type Span = { index: number; end: number; body: string; display: boolean }

/** Mathematics delimited by $…$ or $$…$$. A single $ is only a delimiter when it pairs within the
    paragraph (a line break inside, as LaTeX allows, but not a blank line) and does not read as an amount
    ("$5 and $10"): the closing $ is not followed by a digit, and a body that ends with a space also
    starts with one ("$ x $"). */
function mathSpans(text: string): Span[] {
  const spans: Span[] = []
  let i = 0
  while (i < text.length) {
    const at = text.indexOf('$', i)
    if (at < 0) break
    if (at > 0 && text[at - 1] === '\\') { i = at + 1; continue }
    if (text[at + 1] === '$') {
      const end = text.indexOf('$$', at + 2)
      if (end > at + 2 && text.slice(at + 2, end).trim()) {
        spans.push({ index: at, end: end + 2, body: text.slice(at + 2, end), display: true })
        i = end + 2
      } else i = at + 2
      continue
    }
    const close = text.indexOf('$', at + 1)
    const body = close < 0 ? '' : text.slice(at + 1, close)
    const amount = close >= 0 && (/\d/.test(text[close + 1] || '') || (/\s$/.test(body) && !/^\s/.test(body)))
    if (close < 0 || !body.trim() || /\n\s*\n/.test(body) || amount || text[close - 1] === '\\') { i = at + 1; continue }
    spans.push({ index: at, end: close + 1, body, display: false })
    i = close + 1
  }
  return spans
}

/** A $ that delimits nothing is a literal dollar sign; escape it so Markdown math leaves it alone. */
const literalDollars = (text: string) => text.replace(/(?<!\\)\$/g, '\\$')

/** An underscore that reads as a subscript in prose (T_{A,A}, (X12)_{1,2}, x_1) is a letter, never the start or the end
 * of Markdown emphasis: models write such notation without $, and pairs of them turned the text between into italics.
 * Emphasis written as _word_ is kept (its underscores touch a space or punctuation outside). Links and the
 * mathematics typesetSymbols has just delimited are left alone. */
const SUBSCRIPT_UNDERSCORE = /(?<!\\)(?:(?<=[\p{L}\p{N})\]}])_(?=[\p{L}\p{N}{\\(])|_(?=\{))/gu
const UNTOUCHED = new RegExp(`(${ADDRESS}|\\$[^$\\n]*\\$|\\uE000[^\\uE001]*\\uE001)`, 'iu')
export function subscriptUnderscores(text: string): string {
  return text.split(UNTOUCHED)
    .map((part, index) => index % 2 ? part : part.replace(SUBSCRIPT_UNDERSCORE, '\\_')).join('')
}

function normalizeText(text: string, mathProse: boolean, state: Numbering): string {
  const prepareProse = (part: string, mathBefore: boolean, mathAfter: boolean) => {
    const dollars = literalDollars(ties(part, mathBefore, mathAfter))
    return subscriptUnderscores(prose(mathProse ? typesetSymbols(dollars) : dollars))
  }
  text = theoremHeadings(text
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body: string) => `$$${body}$$`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, body: string) => `$${body.trim()}$`))
  // A bare display environment on its own lines becomes display math.
  text = text.replace(DISPLAY_ENV, (match, start: string, indent: string, env: string, _n: string, _s: string, offset: number, whole: string) => {
    const before = whole.slice(0, offset + start.length).trimEnd()
    return before.endsWith('$$') ? match : `${start}${indent}$$\n${env}\n${indent}$$`
  })
  let out = ''
  let last = 0
  for (const span of mathSpans(text)) {
    out += prepareProse(text.slice(last, span.index), last > 0, true)
    if (span.display) {
      const lineStart = text.lastIndexOf('\n', span.index - 1) + 1
      const lineEnd = text.indexOf('\n', span.end)
      const before = text.slice(lineStart, span.index)
      const after = text.slice(span.end, lineEnd === -1 ? text.length : lineEnd)
      const body = span.body.trim()
      if (!before.trim() && !after.trim()) {
        // Alone on its line(s): a display block, keeping list indentation.
        const numbered = references(numberDisplay(body, state), MATH_REF)
        out += `$$\n${before}${numbered.split('\n').map((line) => line.trim()).join('\n' + before)}\n${before}$$`
      } else {
        // Inside a sentence: keep the paragraph intact, typeset in display style.
        out += inlineMath(body.replace(/\s*\n\s*/g, ' '), true)
      }
    } else {
      out += inlineMath(span.body.replace(/\s*\n\s*/g, ' '), false)
    }
    last = span.end
  }
  return out + prepareProse(text.slice(last), last > 0, false)
}

function resolveReferences(text: string, labels: Map<string, string>): string {
  return text.replace(/([\uE000\uE002])(eq|ref):([^\uE001]*)\uE001/g, (_m, open: string, kind: string, label: string) => {
    const number = labels.get(label)
    const shown = number === undefined ? (kind === 'eq' ? `(${label})` : label) : kind === 'eq' ? `(${number})` : number
    return open === MATH_REF ? `\\text{${shown.replace(/[{}\\]/g, '')}}` : shown
  })
}

export function normalizeMath(source: string, mathProse = false): string {
  return normalizeMathBlocks([source], mathProse)[0]
}

/** normalizeMath for the blocks of one document rendered apart (Markdown notes): equations are numbered through the
 * whole document and a reference resolves in any block. */
export function normalizeMathBlocks(sources: string[], mathProse = false): string[] {
  const state: Numbering = { count: 0, labels: new Map() }
  const parts = sources.map((source) => literalParts(source).map((part, index) => (index % 2 ? part : normalizeText(part, mathProse, state))))
  return parts.map((list) => list.map((part, index) => (index % 2 ? part : resolveReferences(part, state.labels))).join(''))
}

// -- citations such as [M1:L3-L6] or [doc-0123abcd:L12-L28] -----------------------

const CITE = /\[((?:doc-[A-Za-z0-9_-]+|S[\w-]+|[MPT]\d+)(?::L\d+(?:-L?\d+)?)?)\]/g
type MdNode = { type: string; value?: string; checked?: boolean | null; children?: MdNode[]; data?: Record<string, unknown> }

function splitCitations(node: MdNode): MdNode[] {
  const value = node.value || ''
  const out: MdNode[] = []
  let last = 0
  for (const match of value.matchAll(CITE)) {
    const at = match.index ?? 0
    if (at > last) out.push({ type: 'text', value: value.slice(last, at) })
    out.push({ type: 'citation', data: { hName: 'cite', hProperties: { dataCite: match[1] } },
      children: [{ type: 'text', value: match[1] }] })
    last = at + match[0].length
  }
  if (!out.length) return [node]
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) })
  return out
}

function walk(node: MdNode, split: (node: MdNode) => MdNode[], includeInlineCode = false) {
  if (!node.children) return
  node.children = node.children.flatMap((child) => {
    if (child.type === 'text' || (includeInlineCode && child.type === 'inlineCode')) return split(child)
    if (!['code', 'inlineCode', 'math', 'inlineMath', 'link', 'linkReference', 'citation'].includes(child.type)) walk(child, split, includeInlineCode)
    return [child]
  })
}

export const remarkCitations = () => (tree: MdNode) => walk(tree, splitCitations)

// Saved answers can cite a paper in prose, in brackets, or as a single inline code span.
// The id is the literature store's document id; its line numbers belong to that specific text.
const DOCUMENT_LINES = /(?<![\w/-])(doc-[0-9a-f]{24}):L([1-9]\d*)(?:[-–]L?([1-9]\d*))?(?![\w/–-])/g

export const remarkDocumentLines = () => (tree: MdNode) => walk(tree, node => {
  const value = node.value || ''
  const children: MdNode[] = []
  let last = 0
  for (const match of value.matchAll(DOCUMENT_LINES)) {
    const start = Number(match[2]), end = Number(match[3] ?? match[2])
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) continue
    let from = match.index!, to = from + match[0].length
    if (value[from - 1] === '[' && value[to] === ']') { from--; to++ }
    if (node.type === 'inlineCode' && (from !== 0 || to !== value.length)) return [node]
    if (from > last) children.push({ type: 'text', value: value.slice(last, from) })
    children.push({ type: 'citation', data: { hName: 'cite', hProperties: {
      dataDocument: match[1], dataStart: start, dataEnd: end, dataCite: match[0],
    } }, children: [{ type: 'text', value: match[0] }] })
    last = to
  }
  if (!children.length) return [node]
  if (last < value.length) children.push({ type: 'text', value: value.slice(last) })
  return children
}, true)

/** How deep elements may be nested on the page. Browsers stop there themselves when they read HTML, and put what is
 * deeper side by side (512 in Chromium and WebKit); React builds the page without that guard, and Chromium's tab crashes
 * from about 2000. */
const MAX_DEPTH = 512
const NESTING = new Set(['blockquote', 'list', 'listItem', 'emphasis', 'strong', 'delete'])

/** Quotations, lists and emphasis nested beyond MAX_DEPTH stay at that level: their bars, bullets, numbers and style go,
 * all their text stays, and so do task boxes (Notes finds the line to tick by counting them). Goes first, and by a queue:
 * the plugins after it call themselves once per level. */
export const remarkShallow = () => (tree: MdNode) => {
  const queue = [{ node: tree, depth: 0 }]
  for (const { node, depth } of queue) {
    if (!node.children) continue
    // A list keeps its items: they are what is emptied into it.
    if (depth >= MAX_DEPTH && node.type !== 'list') {
      const flat: MdNode[] = [], rest = [...node.children].reverse()
      while (rest.length) {
        const child = rest.pop()!
        if (!NESTING.has(child.type) || !child.children) { flat.push(child); continue }
        let from = 0
        if (typeof child.checked === 'boolean') {
          // A task keeps its box and its own text, as a list of one; what is nested in it follows.
          while (from < child.children.length && !NESTING.has(child.children[from].type)) from++
          flat.push({ type: 'list', children: [{ ...child, children: child.children.slice(0, from) }] })
        }
        for (let i = child.children.length - 1; i >= from; i--) rest.push(child.children[i])
      }
      node.children = flat
    }
    for (const child of node.children) queue.push({ node: child, depth: depth + 1 })
  }
}

type Tree = { children: Iterable<Tree> }
/** Whether a formula KaTeX has built on the page itself is nested beyond MAX_DEPTH (the app's go through the browser's
 * reading of HTML, which stops there). */
export function tooDeep(formula: Tree): boolean {
  let level = [formula]
  for (let depth = 0; level.length; depth++) {
    if (depth > MAX_DEPTH) return true
    level = level.flatMap((node) => [...node.children])
  }
  return false
}

export type PaperLinks = Map<number, { url: string; title: string }>
/** Only link numbers that the saved review assigns to an actual paper. */
export const remarkPaperLinks = (papers: PaperLinks) => (tree: MdNode) => walk(tree, node => {
  const text = node.value || ''
  const children: MdNode[] = []
  let start = 0
  for (const match of text.matchAll(/\[(\d+)\]/g)) {
    const paper = papers.get(Number(match[1]))
    if (!paper) continue
    children.push({ type: 'text', value: text.slice(start, match.index) },
      { type: 'link', ...paper, children: [{ type: 'text', value: match[0] }] })
    start = match.index + match[0].length
  }
  return start ? [...children, { type: 'text', value: text.slice(start) }] : [node]
})

/** A user's message as typed: underscores outside mathematics, code and URLs are letters, never Markdown emphasis. */
export function literalUnderscores(text: string): string {
  if (!text.includes('_')) return text
  const escape = (prose: string) => prose.split(/(\$\$[\s\S]*?\$\$|\$(?:[^$\n]|\n(?!\s*\n))*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\])/)
    .map((part, index) => index % 2 ? part : part.replace(/(?<!\\)_/g, '\\_')).join('')
  return literalParts(text, true).map((part, index) => index % 2 ? part : escape(part)).join('')
}

type SideNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: SideNode[] }
const RIGHT_TO_LEFT = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}]/u

/** List items and quotations take the side their text starts from, for their marker, bar and indent (paragraphs do so
 * in content.css). As there, a formula does not decide. Runs before KaTeX, while a formula is still one node. */
export const rehypeSides = () => (tree: unknown) => {
  // Returns the node's first letter, so that nested items are each read once.
  const visit = (node: SideNode): string | undefined => {
    if (node.type === 'text') return /\p{L}/u.exec(node.value || '')?.[0]
    const classes = node.properties?.className
    if (Array.isArray(classes) && classes.includes('language-math')) return
    let letter: string | undefined
    for (const child of node.children || []) { const found = visit(child); letter ??= found }
    if (letter && (node.tagName === 'li' || node.tagName === 'blockquote')) {
      node.properties = { ...node.properties, dir: RIGHT_TO_LEFT.test(letter) ? 'rtl' : 'ltr' }
    }
    return letter
  }
  visit(tree as SideNode)
}

/** A title the person typed, as Markdown that shows it exactly as typed: only its mathematics is typeset. */
export function typedTitle(text: string, mathProse = false): string {
  const source = text.replace(/\\\(([\s\S]+?)\\\)/g, (_m, body: string) => `$${body.trim()}$`)
  const spans = (part: string, plain: (prose: string) => string) => {
    let out = '', last = 0
    for (const span of mathSpans(part)) { out += plain(part.slice(last, span.index)) + `$${span.body.trim()}$`; last = span.end }
    return out + plain(part.slice(last))
  }
  const literal = (prose: string) => prose.replace(/[!-/:-@[-`{-~]/g, '\\$&')
  return spans(source, prose => mathProse ? spans(typesetSymbols(prose), literal) : literal(prose))
}

/** One line of text (a title, a preview, a label): Markdown's block constructs are read as the characters they are, so
 * that "- ", "> ", "2. ", a code fence or a displayed formula at its start stays on the line. A heading is still read,
 * and shown as its text. The names are those of the
 * parser's own constructs. */
export function remarkOneLine(this: { data: () => object }) {
  const data = this.data() as { micromarkExtensions?: object[] }
  ;(data.micromarkExtensions ??= []).push({ disable: { null: ['list', 'blockQuote', 'codeFenced', 'codeIndented', 'thematicBreak',
    'setextUnderline', 'definition', 'htmlFlow', 'mathFlow', 'table', 'gfmFootnoteDefinition'] } })
}

/** Split streaming text into stable blocks so only the growing tail re-renders. */
export function splitBlocks(text: string): string[] {
  const blocks: string[] = []
  let current: string[] = []
  // This scan runs on every streaming update. Only a matching fence at
  // least as long as the opening one can end a code block.
  let fence = ''
  let math = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (fence) {
      if (trimmed.startsWith(fence) && /^(`+|~+)$/.test(trimmed)) fence = ''
    } else if (trimmed === '$$') math = !math
    else if (!math) fence = /^(`{3,}|~{3,})/.exec(trimmed)?.[0] || ''
    if (!trimmed && !fence && !math && current.length) {
      blocks.push(current.join('\n'))
      current = []
    } else {
      current.push(line)
    }
  }
  if (current.length) blocks.push(current.join('\n'))
  return blocks
}

/** From this length a text is typeset in sections (components/Markdown). Short enough to cover a proof of a few
 * thousand characters: with dozens of displayed formulas it is as heavy to draw as a much longer plain text. */
export const LONG_TEXT = 3_000
export type Section = { text: string; cont: boolean }
const LIST_ITEM = /^(?:(\d{1,9})([.)])|([-*+]))[ \t]+\S/
const INDENTED = /^(?: {2,}|\t)\s*\S/

/** A long text cut into pieces that can be typeset one by one and put end to end with the same result as typesetting
 * it whole. Cuts fall only where a top-level block ends: before a heading, at a blank line before a plain line, and
 * between the items of a long tight list (`cont`: that piece continues the list of the piece before; an ordered
 * piece is renumbered so that it starts where the list had got to). Returns null when the text cannot be cut safely
 * (footnotes, link definitions, raw HTML and macros defined for the formulas after them tie distant parts together) or
 * need not be. */
export function splitSections(text: string, size = 1800): Section[] | null {
  if (/\[\^|^ {0,3}\[[^\]\n]+\]:|^ {0,3}<[A-Za-z!/?]|\\(?:gdef|xdef|global)(?![A-Za-z])/m.test(text)) return null
  const lines = text.split('\n')
  // Lines inside (or delimiting) a code fence or a displayed formula are never a place to cut.
  const closed = codeLines(text)
  let math = false
  for (const [i, line] of lines.entries()) {
    if (closed[i]) continue
    const delimiter = (line.match(/\$\$/g) || []).length % 2 === 1
    closed[i] = math || delimiter
    if (delimiter) math = !math
  }
  const family = (line: string) => { const item = LIST_ITEM.exec(line); return item ? (item[1] ? 'o' + item[2] : item[3]) : '' }
  const cuts = new Map<number, { cont: boolean; number?: string }>()
  let grown = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], kind = closed[i] ? '' : family(line)
    if (i && !closed[i] && !kind && /^\S/.test(line)) {
      // A heading always starts a top-level block; so does a plain line after a blank one.
      if (/^#{1,6}[ \t]/.test(line) ? grown >= size / 3 : !lines[i - 1].trim() && grown >= size) { cuts.set(i, { cont: false }); grown = 0 }
    }
    if (kind && (!i || !lines[i - 1].trim())) {
      // A list starting here: its run of items and indented lines, up to the next blank line.
      let end = i, simple = true
      for (; end < lines.length && lines[end].trim(); end++) {
        if (!(INDENTED.test(lines[end]) || (!closed[end] && family(lines[end]) === kind))) simple = false
      }
      // Tight and alone: not the continuation of a list across a blank line, and not continued after one.
      let before = i - 2, after = end
      while (before >= 0 && !lines[before].trim()) before--
      while (after < lines.length && !lines[after].trim()) after++
      const joins = (index: number) => index >= 0 && index < lines.length && (INDENTED.test(lines[index]) || family(lines[index]) === kind)
      if (simple && !joins(before) && !joins(after)) {
        const first = Number(LIST_ITEM.exec(line)?.[1] ?? 0)
        let items = 0
        for (let at = i; at < end; at++) {
          if (!closed[at] && family(lines[at]) === kind) {
            if (items && grown >= size) { cuts.set(at, { cont: true, number: kind[0] === 'o' ? String(first + items) : undefined }); grown = 0 }
            items++
          }
          grown += lines[at].length + 1
        }
      } else {
        for (let at = i; at < end; at++) grown += lines[at].length + 1
      }
      i = end - 1
      continue
    }
    grown += line.length + 1
  }
  if (!cuts.size) return null
  const sections: Section[] = []
  let from = 0, cont = false
  const close = (to: number) => { sections.push({ text: lines.slice(from, to).join('\n'), cont }); from = to }
  for (const [at, cut] of [...cuts].sort((a, b) => a[0] - b[0])) {
    close(at)
    cont = cut.cont
    if (cut.number) lines[at] = lines[at].replace(/^\d+/, cut.number)
  }
  close(lines.length)
  return sections
}

/** Shorten text for a one-line snippet without cutting inside inline math. */
export function snippet(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  let cut = flat.lastIndexOf(' ', limit)
  if (cut < limit * 0.6) cut = limit
  let head = flat.slice(0, cut)
  if ((head.match(/\$\$/g) || []).length % 2 === 1) head = head.slice(0, head.lastIndexOf('$$'))
  if ((head.replace(/\$\$/g, '').match(/(?<!\\)\$/g) || []).length % 2 === 1) head = head.slice(0, head.lastIndexOf('$'))
  return head.trimEnd() + '…'
}
