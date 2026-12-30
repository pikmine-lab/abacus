// What an interface does with the amounts an entry of packages/application
// answers with: it formats them, compares them, sorts by them, hands them to a
// chart. It makes no other amount out of them: a sum or a difference is a
// figure of its own, and comes from an entry.
//
// Read with the types of the compiler, which tell an amount of an entry from
// what packages/core still gives and from what a person types: it is the
// `amount` or the `balance` that the output of an entry declares. It is followed
// through variables, properties and functions, from one file of an interface to
// another. It is lost where a type written by hand takes over (`value: number`,
// as the properties of a chart), and where a callback receives a bare number.
//
// What draws is let through: the `style` of an element, and those charts.
//
// `interfaceAmounts` in architecture/legacy.json counts, file by file, the
// calculations that stay until an entry answers with their figure.

import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { SyntaxKind } from 'typescript/ast'
import { API, TypeFlags } from 'typescript/sync'
import { foldersOf, nothingToCheck, readJson, sourcesIn } from './files.mjs'

const LEGACY = 'architecture/legacy.json'
const ENTRIES = 'packages/application'

export function checkInterfaceAmounts(root) {
  const findings = []
  const calculations = new Map()
  const api = new API()
  try {
    for (const app of foldersOf(root, 'apps').map((name) => `apps/${name}`)) {
      const own = join(root, app, 'tsconfig.json')
      const config = existsSync(own) ? own : join(root, 'tsconfig.json')
      const [project] = api.createSnapshot({ openProjects: [config] }).getProjects()
      const { found, readsEntries } = calculationsIn(
        realpathSync(root),
        project,
        sourcesIn(root, `${app}/src`),
      )
      if (!readsEntries) findings.push(nothingToCheck(app))
      for (const calculation of found)
        calculations.set(calculation.file, [...(calculations.get(calculation.file) ?? []), calculation])
    }
  } finally {
    api.close()
  }

  const kept = readJson(root, LEGACY).interfaceAmounts
  for (const [file, found] of calculations) {
    const count = kept[file] ?? 0
    if (found.length <= count) continue
    for (const { line, amount } of found)
      findings.push({
        code: 'interface_invents_data',
        file,
        line,
        message: `calculates on ${amount}, an amount an entry answered with. ${count ? `This file makes ${found.length} such calculations, and "interfaceAmounts" in ${LEGACY} keeps ${count}. ` : ''}Have an entry of ${ENTRIES} answer with the figure, worked out by the module that owns it: an interface only formats an amount, compares it, sorts by it or draws it.`,
      })
  }
  for (const [file, count] of Object.entries(kept)) {
    const made = calculations.get(file)?.length ?? 0
    if (made < count)
      findings.push({
        code: 'legacy_list_outdated',
        file: LEGACY,
        message: `keeps ${count} calculations on amounts for ${file} under "interfaceAmounts", which makes ${made}. ${made ? `Write ${made}` : 'Remove the line'}, so that none comes back.`,
      })
  }
  return findings
}

const ARITHMETIC = new Set([
  SyntaxKind.PlusToken,
  SyntaxKind.MinusToken,
  SyntaxKind.AsteriskToken,
  SyntaxKind.AsteriskAsteriskToken,
  SyntaxKind.SlashToken,
  SyntaxKind.PercentToken,
  SyntaxKind.PlusEqualsToken,
  SyntaxKind.MinusEqualsToken,
  SyntaxKind.AsteriskEqualsToken,
  SyntaxKind.AsteriskAsteriskEqualsToken,
  SyntaxKind.SlashEqualsToken,
  SyntaxKind.PercentEqualsToken,
])
/** Either side of these is what the whole expression is worth. */
const EITHER = new Set([
  SyntaxKind.QuestionQuestionToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.AmpersandAmpersandToken,
])
const FUNCTIONS = new Set([
  SyntaxKind.ArrowFunction,
  SyntaxKind.FunctionExpression,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.MethodDeclaration,
])
/** What gives back the number it is given, read or rounded. */
const CONVERSION = /^(Number|parseFloat|parseInt)$/
const CONVERTERS = new Set(['Number', 'Math'])
const AMOUNTS = new Set(['amount', 'balance'])

/** The calculations these files make on amounts of entries, and whether they call any entry at all. */
function calculationsIn(root, project, files) {
  const found = []
  let readsEntries = false
  if (!project) return { found, readsEntries }
  const { program, checker } = project
  const isDeclaredInEntries = (symbol) =>
    symbol?.declarations.some(({ path }) => path.startsWith(`${root}/${ENTRIES}/`)) ?? false

  /** Whether what a name stands for is an amount of an entry, or was read off one. */
  const comesFromAmount = (symbol, seen) => {
    if (!symbol || seen.has(symbol.id)) return false
    if (AMOUNTS.has(symbol.name) && isDeclaredInEntries(symbol)) return true
    seen.add(symbol.id)
    return symbol.declarations.some((handle) => {
      if (!handle.path.startsWith(`${root}/apps/`)) return false
      const declaration = handle.resolve(project)
      if (declaration?.kind === SyntaxKind.BindingElement) {
        const { parent, propertyName, name } = declaration
        const property = (propertyName ?? name).text
        return (
          parent.kind === SyntaxKind.ObjectBindingPattern &&
          comesFromAmount(checker.getPropertyOfType(checker.getTypeAtLocation(parent), property), seen)
        )
      }
      if (declaration?.kind === SyntaxKind.ShorthandPropertyAssignment)
        return comesFromAmount(checker.getShorthandAssignmentValueSymbol(declaration), seen)
      if (FUNCTIONS.has(declaration?.kind)) return returnsAmount(declaration, seen)
      return isAmount(declaration?.initializer, seen)
    })
  }

  /** Whether an expression is worth an amount of an entry, as its text or as a number. */
  const isAmount = (node, seen = new Set()) => {
    switch (node?.kind) {
      case SyntaxKind.Identifier:
        return comesFromAmount(checker.getSymbolAtLocation(node), seen)
      case SyntaxKind.PropertyAccessExpression:
        return comesFromAmount(checker.getSymbolAtLocation(node.name), seen)
      case SyntaxKind.ElementAccessExpression:
        return comesFromAmount(checker.getSymbolAtLocation(node.argumentExpression), seen)
      case SyntaxKind.ParenthesizedExpression:
      case SyntaxKind.NonNullExpression:
      case SyntaxKind.AsExpression:
      case SyntaxKind.SatisfiesExpression:
        return isAmount(node.expression, seen)
      case SyntaxKind.PrefixUnaryExpression:
        return isAmount(node.operand, seen)
      case SyntaxKind.ConditionalExpression:
        return isAmount(node.whenTrue, seen) || isAmount(node.whenFalse, seen)
      case SyntaxKind.BinaryExpression:
        return (
          EITHER.has(node.operatorToken.kind) && (isAmount(node.left, seen) || isAmount(node.right, seen))
        )
      case SyntaxKind.ArrowFunction:
      case SyntaxKind.FunctionExpression:
        return returnsAmount(node, seen)
      case SyntaxKind.CallExpression: {
        const { expression: called } = node
        const converts = CONVERSION.test(called.text) || CONVERTERS.has(called.expression?.text)
        if (converts) return node.arguments.some((argument) => isAmount(argument, seen))
        // amount.replace(…), or a function of the interface.
        return (
          isAmount(called, seen) ||
          (called.kind === SyntaxKind.PropertyAccessExpression && isAmount(called.expression, seen))
        )
      }
      default:
        return false
    }
  }

  const returnsAmount = ({ body }, seen) => {
    if (body?.kind !== SyntaxKind.Block) return isAmount(body, seen)
    let returns = false
    const visit = (node) => {
      if (node.kind === SyntaxKind.ReturnStatement) returns ||= isAmount(node.expression, seen)
      else if (!FUNCTIONS.has(node.kind)) node.forEachChild(visit)
    }
    body.forEachChild(visit)
    return returns
  }

  for (const file of files) {
    const source = program.getSourceFile(join(root, file))
    if (!source) continue
    const isText = (node) => (checker.getTypeAtLocation(node).flags & TypeFlags.StringLike) !== 0

    /** `counted` inside a calculation already found: its own operands are part of it. */
    const visit = (node, counted) => {
      if (node.kind === SyntaxKind.ImportDeclaration)
        readsEntries ||= isDeclaredInEntries(checker.getSymbolAtLocation(node.moduleSpecifier))
      if (node.kind === SyntaxKind.JsxAttribute && node.name.text === 'style') return
      if (node.kind === SyntaxKind.CallExpression && /^(sort|toSorted)$/.test(node.expression.name?.text))
        return visit(node.expression, counted)

      let within = counted && !FUNCTIONS.has(node.kind)
      if (node.kind === SyntaxKind.BinaryExpression && ARITHMETIC.has(node.operatorToken.kind) && !within) {
        const amount = [node.left, node.right].find((side) => isAmount(side))
        if (amount && !isText(node)) {
          within = true
          const start = amount.getStart(source)
          found.push({
            file,
            line: source.text.slice(0, start).split('\n').length,
            amount: source.text.slice(start, amount.end),
          })
        }
      }
      node.forEachChild((child) => {
        visit(child, within)
      })
    }
    visit(source, false)
  }
  return { found, readsEntries }
}
