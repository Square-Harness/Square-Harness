// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What a name or a LaTeX link under the cursor stands for, read in the text with the grammars the editor already uses.
// Nothing is run. It knows names, not types: two methods of the same name in two classes are two definitions of it.

import { pythonLanguage } from '@codemirror/lang-python'
import { juliaLanguage } from '@plutojl/lang-julia'
import type { Span } from './handle'

type Tree = ReturnType<typeof pythonLanguage.parser.parse>
type SyntaxNode = Tree['topNode']

export type Code = 'python' | 'julia'
/** A module a file imports. `parts`: its dotted name; `folder`: where a relative import starts, else null. */
type Module = { parts: string[]; folder: string | null }
export type Name = Span & {
  word: string
  /** A Julia macro: `@word`. */
  macro: boolean
  /** The files this one takes names from. */
  modules: Module[]
  /** Included files (Julia), from the linked folder. */
  included: string[]
  /** The text says which module it comes from: a definition elsewhere is another one of the same name. */
  strict: boolean
  /** The files it can be the name of, when it is an imported module. */
  files: string[]
}
/** A link to a file: the paths it can stand for, in order. */
export type FileLink = { files: string[]; shown: string }
export type LatexLink = FileLink | { label: string } | { cite: string }

const same = (a: string, b: string) => a.normalize() === b.normalize()
const folderOf = (path: string) => path.split('/').slice(0, -1)
/** `path` from this folder; null above the linked folder. */
function from(folder: string[], path: string): string | null {
  const all = [...folder]
  for (const part of path.split('/')) {
    if (part === '..') { if (all.pop() === undefined) return null } else if (part && part !== '.') all.push(part)
  }
  return all.join('/')
}
/** Its possible places: beside the file it is written in, then beside each folder around it. */
const around = (file: string, names: string[]) => folderOf(file).reduceRight<string[][]>((all, _, i, parts) => [...all, parts.slice(0, i)], [folderOf(file)])
  .flatMap((folder) => names.map((name) => from(folder, name)).filter((path) => path !== null))

/** The file of a Python module, or of a package. */
function filesOf({ parts, folder }: Module, path: string): string[] {
  const name = parts.join('/'), files = parts.length ? [name + '.py', name + '/__init__.py'] : ['__init__.py']
  return folder === null ? around(path, files) : files.map((file) => from(folder.split('/').filter(Boolean), file)!)
}

/** A text read once: the same one is asked for its imports, the name and the definitions. */
export class Source {
  readonly text: string
  readonly code: Code
  readonly tree: Tree
  constructor(text: string, code: Code) {
    this.text = text
    this.code = code
    this.tree = (code === 'python' ? pythonLanguage : juliaLanguage).parser.parse(text)
  }
  at = (node: SyntaxNode) => this.text.slice(node.from, node.to)

  /** The name at `pos`, in the file `path`; a link when it is a module or an included file; null on anything else. */
  under(pos: number, path: string): Name | FileLink | null {
    for (const side of [1, -1] as const) {
      let node = this.tree.resolveInner(pos, side)
      if (node.name === 'MacroIdentifier') node = node.getChild('Identifier') ?? node
      if (node.name === 'StringLiteral' && node.parent?.prevSibling?.name === 'Identifier' && this.at(node.parent.prevSibling) === 'include') {
        const name = this.at(node).replace(/^"+|"+$/g, '')
        return { files: [from(folderOf(path), name)].filter((file) => file !== null), shown: name }
      }
      if (!['VariableName', 'PropertyName', 'Identifier'].includes(node.name)) continue
      const name = this.code === 'python' ? this.pythonName(node, path) : this.juliaName(node, path)
      return 'shown' in name ? name : { from: node.from, to: node.to, ...name }
    }
    return null
  }

  private pythonName(node: SyntaxNode, path: string): Omit<Name, keyof Span> | FileLink {
    const word = this.at(node), here = folderOf(path), importing = node.parent?.name === 'ImportStatement'
    const bound: { name: string; module: Module; original?: string }[] = []
    const modules: Module[] = []
    let link: Module | null = null  // the module whose name ends at the cursor
    this.tree.iterate({ enter: ({ name, node: found }) => {
      if (name !== 'ImportStatement') return
      const takes = found.firstChild?.name === 'from'  // from ..a.b import x as y, z   |   import a.b as c, d
      let dots = 0, names = !takes, alias = false, item: { dotted: string[]; as?: string } | null = null
      const parts: string[] = [], items: { dotted: string[]; as?: string }[] = []
      const module = (dotted: string[]): Module => ({ parts: [...dotted], folder: dots ? here.slice(0, Math.max(0, here.length - dots + 1)).join('/') : null })
      for (let child = found.firstChild!.nextSibling; child; child = child.nextSibling) {
        const text = this.at(child)
        if (child.name === 'import') names = true
        else if (child.name === 'as') alias = true
        else if (child.name === ',') { item = null; alias = false }
        else if (!names && child.name === 'VariableName') { parts.push(text); if (child.to === node.to) link = module(parts) }
        else if (!names && !parts.length) dots += text.split('.').length - 1  // `...` is one piece
        else if (child.name === 'VariableName') {
          if (!item) items.push(item = { dotted: [] })
          if (alias) item.as = text
          else { item.dotted.push(text); if (!takes && child.to === node.to) link = module(item.dotted) }
        }
      }
      if (takes) modules.push(module(parts))  // of `import *` too
      for (const { dotted, as } of items) bound.push(takes ? { name: as ?? dotted[0], original: dotted[0], module: module(parts) } : { name: as ?? dotted.join('.'), module: module(dotted) })
    } })
    if (link) return { files: filesOf(link, path), shown: (link as Module).parts.join('.') }
    const object = node.name === 'PropertyName' && node.parent?.firstChild ? this.at(node.parent.firstChild) : ''
    // `np.linalg.norm`: what `np` stands for, then the rest of the way.
    const owner = bound.find(({ name, original }) => object ? (object + '.').startsWith(name + '.') : name === word || importing && original === word)
    if (!owner) return { word, macro: false, modules: [...modules, ...bound.map(({ module }) => module)], included: [], strict: false, files: [] }
    const { module, original, name } = owner, rest = object.slice(name.length + 1)
    const inner = { ...module, parts: [...module.parts, ...(original ? [original] : []), ...(object && rest ? rest.split('.') : [])] }
    // What an imported class or function holds is in the module it comes from.
    return { word: !object && original || word, macro: false, modules: object ? inner.parts.map((_, i, all) => ({ ...module, parts: all.slice(0, all.length - i) })).slice(0, inner.parts.length - module.parts.length + 1) : [module], included: [], strict: true, files: object ? [] : filesOf(inner, path) }
  }

  private juliaName(node: SyntaxNode, path: string): Omit<Name, keyof Span> {
    const modules: Module[] = [], included: string[] = []
    this.tree.iterate({ enter: ({ name, node: found }) => {
      if (name === 'ImportPath') modules.push({ parts: found.getChildren('Identifier').map(this.at), folder: null })
      if (name === 'CallExpression' && found.firstChild?.name === 'Identifier' && this.at(found.firstChild) === 'include') {
        const file = found.getChild('Arguments')?.getChild('StringLiteral')
        const to = file && from(folderOf(path), this.at(file).replace(/^"+|"+$/g, ''))
        if (to) included.push(to)
      }
    } })
    let head: SyntaxNode | null = node
    while (head && head.name !== 'Signature') head = head.parent
    const own = head?.parent?.name === 'MacroDefinition' && this.named(head.firstChild)?.node.from === node.from
    return { word: this.at(node), macro: own || node.parent?.name === 'MacroIdentifier', modules, included, strict: false, files: [] }
  }

  /** The name a definition's head gives, and whether it is that of a function: `Base.show(io, x)::T where S`. */
  private named(node: SyntaxNode | null | undefined): { node: SyntaxNode; call: boolean } | null {
    let call = false
    for (;;) {
      if (!node) return null
      if (node.name === 'Identifier') return { node, call }
      if (node.name === 'BinaryExpression') {
        if (!['where', 'SubTypeOp'].includes(node.firstChild?.nextSibling?.name ?? '')) return null
      } else if (node.name === 'CallExpression') call = true
      else if (node.name === 'FieldExpression') { node = node.lastChild; continue }
      else if (!['ParametrizedExpression', 'TypeHeadSubtype', 'TypeHeadSubtypeLhs', 'Field'].includes(node.name)) return null
      node = node.firstChild
    }
  }

  /** The definitions of a name here: functions, classes, structures, modules, macros; else the first value given to it
   * outside any function. */
  definitions(word: string, macro = false): Span[] {
    const found: Span[] = [], values: Span[] = []
    const add = (node: SyntaxNode | null | undefined, to = found) => { if (node && same(this.at(node), word)) to.push({ from: node.from, to: node.to }) }
    const within = (node: SyntaxNode, kinds: string[]) => { for (let up = node.parent; up; up = up.parent) if (kinds.includes(up.name)) return true; return false }
    this.tree.iterate({ enter: ({ name, node }) => {
      if (this.code === 'python') {
        if (name === 'FunctionDefinition' || name === 'ClassDefinition') add(node.getChild('VariableName'))
        else if (name === 'AssignStatement' && node.getChildren('VariableName').some((target) => same(this.at(target), word)) && !within(node, ['FunctionDefinition'])) {
          const last = node.getChildren('AssignOp').at(-1)
          for (const target of node.getChildren('VariableName')) if (last && target.from < last.from) add(target, values)
        }
        return
      }
      if (macro) { if (name === 'MacroDefinition') add(this.named(node.getChild('Signature')?.firstChild)?.node); return }
      if (name === 'FunctionDefinition') add(this.named(node.getChild('Signature')?.firstChild)?.node)
      else if (name === 'StructDefinition' || name === 'AbstractDefinition' || name === 'PrimitiveDefinition') add(this.named(node.getChild('TypeHead')?.firstChild)?.node)
      else if (name === 'ModuleDefinition') add(node.getChild('Identifier'))
      else if (name === 'Assignment') {
        const target = this.named(node.firstChild)
        if (target?.call) add(target.node)
        else for (const value of target ? [target.node] : ['OpenTuple', 'TupleExpression'].includes(node.firstChild?.name ?? '') ? node.firstChild!.getChildren('Identifier') : [])
          if (same(this.at(value), word) && !within(node, ['FunctionDefinition', 'MacroDefinition', 'StructDefinition', 'LetStatement', 'ForStatement', 'WhileStatement', 'Arguments', 'DoClause', 'ArrowFunctionExpression'])) add(value, values)
      }
    } })
    return found.length ? found : values.slice(0, 1)
  }
}

/** Whether this file is one the name is imported from: `exact`, the module itself; else inside its package. */
export function importedFrom(path: string, { modules, included }: Name): 'exact' | 'inside' | null {
  if (included.includes(path)) return 'exact'
  const plain = '/' + path.replace(/\.[^./]+$/, '').replace(/\/__init__$/, '')
  let inside = false
  for (const { parts, folder } of modules) {
    const name = '/' + parts.join('/')
    if (folder === null ? plain.endsWith(name) : plain === [folder && '/' + folder, parts.length ? name : ''].join('')) return 'exact'
    if (folder === null ? plain.includes(name + '/') : plain.startsWith([folder && '/' + folder, parts.length ? name : ''].join('') + '/')) inside = true
  }
  return inside ? 'inside' : null
}

/** The paragraph around `pos`: the arguments of these commands hold no empty line. */
function paragraph(text: string, pos: number): Span {
  const blank = /\n[ \t]*\n/g
  let start = 0, end = text.length
  for (let match; (match = blank.exec(text));) {
    if (match.index >= pos) { end = match.index; break }
    start = blank.lastIndex--
  }
  return { from: start, to: end }
}
/** The LaTeX command with a link at `pos`: a file (\input), a label (\ref and its kind), an entry (\cite and its kind). */
export function latexLink(text: string, pos: number, path: string): LatexLink & Span | null {
  const { from: start, to: end } = paragraph(text, pos)
  for (const match of text.slice(start, end).matchAll(/\\([A-Za-z]+)\*?((?:\s*\[[^\][]*\])*)\s*\{([^{}]*)\}/g)) {
    const from = start + match.index, to = from + match[0].length
    if (pos < from || pos > to) continue
    const command = match[1], inside = to - 1 - match[3].length
    // Of several keys, the one under the cursor; on the command itself, the first.
    let at = inside, key = ''
    for (const part of match[3].split(',')) {
      key = part
      if (pos <= at + part.length) break
      at += part.length + 1
    }
    if (pos < inside || pos === to) { key = match[3].split(',')[0]; at = inside }
    const name = key.trim(), span = { from: at + key.length - key.trimStart().length, to: at + key.trimEnd().length }
    if (!name) return null
    const lower = command.toLowerCase()
    if (['input', 'include', 'subfile'].includes(command)) return { ...span, files: around(path, [name + '.tex', name]), shown: name }
    if (['bibliography', 'addbibresource'].includes(command)) return { ...span, files: around(path, [name, name + '.bib']), shown: name }
    if (lower.includes('cite')) return { ...span, cite: name }
    if (lower.endsWith('ref') && !['href', 'hyperref'].includes(lower)) return { ...span, label: name }
    return null
  }
  return null
}
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Where a label or an entry of the bibliography is defined; not in a comment. */
export function latexTargets(text: string, link: { label: string } | { cite: string }): Span[] {
  const key = literal('label' in link ? link.label : link.cite)
  const where = 'label' in link ? `\\\\label\\s*\\{\\s*(${key})\\s*\\}` : `(?:@\\s*[A-Za-z]+\\s*[{(]|\\\\bibitem\\s*(?:\\[[^\\]]*\\])?\\s*\\{)\\s*(${key})\\s*[,}\\n]`
  return Array.from(text.matchAll(new RegExp(where, 'gd')))
    .filter((match) => !/(?:^|[^\\])(?:\\\\)*%/.test(text.slice(text.lastIndexOf('\n', match.index - 1) + 1, match.index)))
    .map((match) => { const [from, to] = match.indices![1]!; return { from, to } })
}
