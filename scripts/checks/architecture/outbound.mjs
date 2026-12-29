// Who calls out over the network: packages/market, for public prices and
// rates, and nobody else. Everything personal is declared, never fetched.
//
// A package is refused the globals that go out (fetch, WebSocket, EventSource,
// navigator.sendBeacon), and the modules that open a connection. An interface
// may call what its own server answers, at an address that shows it: a path
// written in the call. A call made by a library is not seen here.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SyntaxKind } from 'typescript/ast'
import { API } from 'typescript/sync'
import { foldersOf, nothingToCheck, sourcesIn } from './files.mjs'

/** The module of market data, and the test tools, which serve and call local addresses. */
const GO_OUT = new Set(['market', 'test-harness', 'use-cases', 'use-case-language'])

const CONNECTING_MODULE = /^(node:)?(https?|http2|net|tls|dgram)$|^undici(\/|$)/
const GOING_OUT = new Set(['fetch', 'WebSocket', 'EventSource'])
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'self', 'global'])

export function checkOutbound(root) {
  const findings = []
  const sources = (parent, kept) =>
    foldersOf(root, parent)
      .filter(kept)
      .flatMap((name) => sourcesIn(root, `${parent}/${name}/src`))
  const check = (files, place, options, message) => {
    if (!files.length) findings.push(nothingToCheck(place))
    for (const file of files)
      for (const { what, line } of outboundIn(readFileSync(join(root, file), 'utf8'), file, options))
        findings.push({ code: 'outbound_call_outside_market', file, line, message: message(what) })
  }

  check(
    sources('packages', (name) => !GO_OUT.has(name)),
    'packages',
    { ownPaths: false },
    (what) =>
      `uses ${what}. Only packages/market goes out over the network, for public prices and rates: move the call there and use what @abacus/market exports. Anything else is declared by the person, never fetched.`,
  )
  check(
    sources('apps', () => true),
    'apps',
    { ownPaths: true },
    (what) =>
      `uses ${what} on something else than a path written in the call. An interface calls its own routes only: write the address there, as in fetch('/api/…'). Public prices and rates are read by packages/market, through an entry of @abacus/application.`,
  )
  return findings
}

let compiler

/**
 * What a source file uses to go out, with its line. With `ownPaths`, as for an
 * interface, a call to a written path is let through and imports are not read: a
 * server listens with the same modules.
 */
function outboundIn(source, file, { ownPaths }) {
  compiler ??= new API()
  const parsed = compiler.createSourceFile(file, source)
  parsed.dispose()

  const found = []
  const add = (what, node) => found.push({ what, line: source.slice(0, node.end).split('\n').length })
  const visit = (node, parent) => {
    const calls = node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression
    if (ownPaths && calls && goingOut(node.expression, node) && isOwnPath(node.arguments?.[0])) {
      for (const argument of node.arguments) visit(argument, node)
      return
    }
    const global = goingOut(node, parent)
    if (global) add(global, node)
    else if (!ownPaths && isImported(node, parent) && CONNECTING_MODULE.test(node.text)) add(node.text, node)
    node.forEachChild((child) => visit(child, node))
  }
  parsed.sourceFile.forEachChild((node) => visit(node, parsed.sourceFile))
  return found
}

/** Where a name is the one of a member or of a type, not the global of that name. */
const NAMES_A_MEMBER = new Set([
  SyntaxKind.PropertyAccessExpression,
  SyntaxKind.PropertyAssignment,
  SyntaxKind.PropertyDeclaration,
  SyntaxKind.PropertySignature,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.MethodSignature,
  SyntaxKind.JsxAttribute,
])
const NAMES_A_TYPE = new Set([SyntaxKind.TypeQuery, SyntaxKind.TypeReference, SyntaxKind.QualifiedName])

/**
 * The global that goes out a node stands for, called or handed over, by its name
 * alone or taken from the global object; undefined for anything else.
 */
function goingOut(node, parent) {
  if (node.kind === SyntaxKind.Identifier)
    return GOING_OUT.has(node.text) &&
      !NAMES_A_TYPE.has(parent.kind) &&
      !(NAMES_A_MEMBER.has(parent.kind) && parent.name.pos === node.pos)
      ? node.text
      : undefined
  const member = memberOf(node)
  if (GOING_OUT.has(member) && GLOBAL_OBJECTS.has(node.expression.text)) return member
  const owner = member === 'sendBeacon' && (node.expression.text ?? memberOf(node.expression))
  return owner === 'navigator' ? 'navigator.sendBeacon' : undefined
}

/** The member an expression takes from an object, `a.b` or `a['b']`. */
const memberOf = (node) =>
  node.kind === SyntaxKind.PropertyAccessExpression
    ? node.name.text
    : node.kind === SyntaxKind.ElementAccessExpression
      ? node.argumentExpression?.text
      : undefined

/** The name of a module, where it is imported, exported from or required. */
const isImported = (node, parent) =>
  node.kind === SyntaxKind.StringLiteral &&
  (parent.kind === SyntaxKind.ImportDeclaration ||
    parent.kind === SyntaxKind.ExportDeclaration ||
    (parent.kind === SyntaxKind.CallExpression &&
      (parent.expression.kind === SyntaxKind.ImportKeyword || parent.expression.text === 'require')))

/** `/api/x`, not `//host`, which leaves the application, nor a slash followed by a value, which may. */
const isOwnPath = (address) =>
  address?.kind === SyntaxKind.TemplateExpression
    ? /^\/[^/\\\s]/.test(address.head.text)
    : (address?.kind === SyntaxKind.StringLiteral ||
        address?.kind === SyntaxKind.NoSubstitutionTemplateLiteral) &&
      /^\/(?![/\\\s])/.test(address.text)
