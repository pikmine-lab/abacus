// The SQL a TypeScript file holds, and the tables it names.
//
// A query is a tagged template (sql`…`, tx`…`: the driver is the only thing a
// back-end file tags a template for) or what `unsafe` is given. The compiler
// finds them, so that a comment or a message quoting SQL is not one.
//
// It reads the names that are written. One built while running stands as `$`,
// and so does each interpolation.

import { SyntaxKind } from 'typescript/ast'
import { API } from 'typescript/sync'

let compiler

/**
 * The queries of a source file, each with its line, whether it goes through
 * `unsafe`, and the tables it names: { schema?, name, line }.
 */
export function queriesOf(source, file = 'query.ts') {
  compiler ??= new API()
  const parsed = compiler.createSourceFile(file, source)
  parsed.dispose()

  const queries = []
  const visit = (node) => {
    if (node.kind === SyntaxKind.TaggedTemplateExpression) queries.push(textOf(node.template, source))
    else if (node.kind === SyntaxKind.CallExpression && calledName(node.expression) === 'unsafe')
      queries.push({ ...textOf(node.arguments[0] ?? node.expression, source), unsafe: true })
    node.forEachChild(visit)
  }
  parsed.sourceFile.forEachChild(visit)

  const read = queries.map(({ text, start, unsafe = false }) => ({ start, unsafe, tokens: tokensOf(text) }))
  // A clause named in one template may be used from a fragment written in another.
  const clauses = new Set(read.flatMap(({ tokens }) => clausesOf(tokens)))
  const lineAt = (offset) => source.slice(0, offset).split('\n').length
  return read.map(({ start, unsafe, tokens }) => ({
    line: lineAt(start),
    unsafe,
    tables: tablesOf(tokens)
      .filter(({ schema, name }) => schema || !clauses.has(name))
      .map(({ schema, name, at }) => ({ schema, name, line: lineAt(start + at) })),
  }))
}

/** The last name of what is called: sql.unsafe, sql['unsafe'], or unsafe taken out of it. */
const calledName = (callee) => (callee.name ?? callee.argumentExpression ?? callee).text

const LITERALS = new Set([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateExpression,
])

/** The text of a query, as long as its source so that a position in one is a position in the other. */
function textOf(node, source) {
  if (!node || !LITERALS.has(node.kind)) return { text: '$', start: node?.pos ?? 0 }
  const start = node.pos + source.slice(node.pos).search(/['"`]/) + 1
  let text = ''
  let from = start
  for (const span of node.templateSpans ?? []) {
    const open = source.lastIndexOf('${', span.expression.pos)
    const close = source.indexOf('}', span.literal.pos)
    text += `${source.slice(from, open)}$${source.slice(open + 1, close + 1).replace(/[^\n]/g, ' ')}`
    from = close + 1
  }
  return { text: text + source.slice(from, node.end - 1), start }
}

const NAME = '(?:"[^"]+"|[A-Za-z_$][\\w$]*)'
const TOKEN = new RegExp(
  `--[^\\n]*|/\\*[\\s\\S]*?\\*/|'(?:[^']|'')*'|${NAME}(?:\\s*\\.\\s*(?:${NAME}|\\*))*|[\\d.]+|\\S`,
  'g',
)

/** The words and signs of a query, comments left out, each with the parentheses it sits in. */
function tokensOf(text) {
  const tokens = []
  const open = [{ before: undefined }]
  for (const { 0: raw, index: at } of text.matchAll(TOKEN)) {
    if (/^(--|\/\*)/.test(raw)) continue
    if (raw === ')' && open.length > 1) open.pop()
    const isName = /^["A-Za-z_$]/.test(raw)
    const word = isName && !raw.includes('"') ? raw.toLowerCase().replace(/\s/g, '') : raw
    tokens.push({ word, isName, at, group: open.at(-1) })
    if (raw === '(') open.push({ before: tokens.at(-2)?.word })
  }
  return tokens
}

/** The names WITH gives: `name [(columns)] as [not] [materialized] (`. */
function clausesOf(tokens) {
  return tokens.flatMap(({ word, group }, i) => {
    if (word !== 'as') return []
    let next = i + 1
    while (['not', 'materialized'].includes(tokens[next]?.word)) next++
    if (tokens[next]?.word !== '(') return []
    let name = i - 1
    if (tokens[name]?.word === ')') while (name >= 0 && tokens[name].word !== '(') name--
    if (tokens[name]?.word === '(') name--
    return tokens[name]?.isName && tokens[name].group === group ? [tokens[name].word] : []
  })
}

/** `extract(year from day)` and its kind: a FROM that names no table. */
const FROM_FUNCTIONS = new Set(['extract', 'substring', 'trim', 'overlay'])
const LIST_ENDS = new Set(
  'where group order having limit offset union except intersect window returning fetch for set when ;'.split(
    ' ',
  ),
)

function tablesOf(tokens) {
  const tables = []

  /** The table named at `i`, unless a subquery or a function stands there. */
  const table = (i, mayBeFunction = false) => {
    while (['only', 'lateral', 'table'].includes(tokens[i]?.word)) i++
    const token = tokens[i]
    if (!token?.isName || (mayBeFunction && tokens[i + 1]?.word === '(')) return
    const parts = token.word.split('.').map((part) => part.trim().replaceAll('"', ''))
    tables.push({ schema: parts.at(-2), name: parts.at(-1), at: token.at })
  }
  /** Those of a list, the joins in between read on their own. */
  const list = (i) => {
    const { group } = tokens[i - 1]
    table(i, true)
    for (let next = i; next < tokens.length; next++) {
      const token = tokens[next]
      if (token.group !== group) {
        if (token.word === ')') return
        continue
      }
      if (LIST_ENDS.has(token.word)) return
      if (token.word === ',') table(next + 1, true)
    }
  }

  tokens.forEach(({ word, group }, i) => {
    const before = tokens[i - 1]?.word
    if (word === 'from') {
      if (before !== 'distinct' && !FROM_FUNCTIONS.has(group.before)) list(i + 1)
    } else if (word === 'using') {
      if (tokens[i + 1]?.word !== '(') list(i + 1)
    } else if (word === 'truncate' || word === 'lock') list(i + 1)
    else if (word === 'join') table(i + 1, true)
    else if (word === 'into') table(i + 1)
    else if (word === 'update' && !['for', 'key', 'do'].includes(before)) table(i + 1)
  })
  return tables.sort((a, b) => a.at - b.at)
}
