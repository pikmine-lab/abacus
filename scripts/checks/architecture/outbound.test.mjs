import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codes, fakeRepository } from './fake-repository.mjs'
import { checkOutbound } from './outbound.mjs'

const found = (changes) => codes(checkOutbound(fakeRepository(changes)))

test('a repository that calls nobody passes', () => {
  assert.deepEqual(found(), [])
})

test('a package that reaches a global that goes out is refused, however it is written', () => {
  for (const line of [
    "fetch('https://example.com')",
    "fetch('/api/x')",
    'export const get = fetch',
    'export const options = { fetch }',
    'export const options = { customFetch: fetch }',
    'globalThis.fetch(url)',
    "globalThis['fetch'](url)",
    'export const { fetch: get } = globalThis',
    "new WebSocket('wss://example.com')",
    "new EventSource('https://example.com')",
    'new globalThis.WebSocket(url)',
    'export const Live = EventSource',
    'navigator.sendBeacon(url)',
  ])
    assert.deepEqual(
      found({ 'packages/ledger/src/balance.ts': `${line}\n` }),
      ['outbound_call_outside_market packages/ledger/src/balance.ts'],
      line,
    )
})

test('a package that imports what opens a connection is refused, however it is imported', () => {
  for (const line of [
    "import { get } from 'node:http'",
    "import https from 'node:https'",
    "import { connect } from 'node:net'",
    "import { connect } from 'node:http2'",
    "import { connect } from 'node:tls'",
    "import { createSocket } from 'node:dgram'",
    "import { request } from 'undici'",
    "import { get } from 'http'",
    "export * from 'undici'",
    "const later = () => import('node:https')",
    "const { get } = require('node:http')",
  ])
    assert.deepEqual(
      found({ 'packages/auth/src/index.ts': `${line}\n` }),
      ['outbound_call_outside_market packages/auth/src/index.ts'],
      line,
    )
})

test('every package is read, core and those the graph does not name included', () => {
  for (const file of [
    'packages/core/src/services/accounts.ts',
    'packages/application/src/index.ts',
    'packages/kernel/src/index.ts',
    'packages/data-seed/src/main.ts',
  ])
    assert.deepEqual(found({ [file]: 'fetch(url)\n' }), [`outbound_call_outside_market ${file}`], file)
})

test('market goes out, and so do the test tools', () => {
  const calls = "import { createServer } from 'node:http'\nfetch('https://example.com')\n"
  assert.deepEqual(
    found({
      'packages/market/src/sources.ts': calls,
      'packages/test-harness/src/market.ts': calls,
      'packages/use-cases/src/environment/index.ts': calls,
      'packages/use-case-language/src/index.ts': calls,
      'packages/ledger/src/balance.test.ts': calls,
      'packages/application/driver/index.ts': calls,
    }),
    [],
  )
})

test('a fetch that is not the global one, and a text that names it, pass', () => {
  assert.deepEqual(
    found({
      'packages/ledger/src/balance.ts': [
        '// fetch(url) from node:http',
        "export const label = 'fetch', module = 'node:http'",
        'export type Fetcher = typeof fetch',
        'export const read = (handler) => handler.fetch(1)',
        'export const handler = { fetch: (request) => request, fetcher: 1 }',
        'export class Reader { fetch() {} }',
        'export type Live = (socket: WebSocket, events: EventSource) => void',
        'export const beacon = (radio) => radio.sendBeacon(1)',
        '',
      ].join('\n'),
    }),
    [],
  )
})

test('an interface may fetch a path of its own', () => {
  assert.deepEqual(
    found({
      'apps/web/src/components/search.tsx': [
        "fetch('/api/x')",
        "window.fetch('/api/x', { method: 'POST' })",
        "new EventSource('/api/x')",
        "navigator.sendBeacon('/api/x', data)",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a file, not a template.
        'fetch(`/api/x?q=${encodeURIComponent(term)}`)',
        '',
      ].join('\n'),
    }),
    [],
  )
})

test('an interface that fetches anything but a written path of its own is refused', () => {
  for (const call of [
    "fetch('https://example.com')",
    "fetch('//example.com')",
    "fetch('/\\\\example.com')",
    'fetch(url)',
    'fetch()',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a file, not a template.
    'fetch(`${base}/api/x`)',
    // The path may start with a slash of its own, and name a host.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a file, not a template.
    'fetch(`/${path}`)',
    'export const get = fetch',
    'globalThis.fetch(url)',
    "new EventSource('https://example.com')",
    'new WebSocket(url)',
    "navigator.sendBeacon('https://example.com', data)",
    'window.navigator.sendBeacon(url)',
    "navigator['sendBeacon'](url)",
  ])
    assert.deepEqual(
      found({ 'apps/web/src/lib/x.ts': `${call}\n` }),
      ['outbound_call_outside_market apps/web/src/lib/x.ts'],
      call,
    )
})

test('the refusal gives the line of each call and says where it goes instead', () => {
  const findings = checkOutbound(
    fakeRepository({
      'packages/ledger/src/balance.ts': "import 'undici'\n\nfetch(url)\n",
      'apps/mcp/src/main.ts': '\nfetch(url)\n',
    }),
  )
  assert.deepEqual(
    findings.map(({ file, line }) => `${file}:${line}`),
    ['packages/ledger/src/balance.ts:1', 'packages/ledger/src/balance.ts:3', 'apps/mcp/src/main.ts:2'],
  )
  for (const { message } of findings) assert.match(message, /packages\/market/)
})

test('no package or no interface to read is refused', () => {
  assert.deepEqual(found({ 'apps/web/src/app/(app)/[id]/page.tsx': null, 'apps/mcp/src/main.ts': null }), [
    'nothing_to_check apps',
  ])
})
