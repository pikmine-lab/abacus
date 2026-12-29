import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { auth } from './auth.ts'
import { clientDomain } from './authorizations.ts'

after(() => auth.options.database.end())

test('a client is known by the host of its metadata document, never by the site it declares', () => {
  assert.equal(clientDomain('https://claude.ai/oauth/client.json', 'https://example.com'), 'claude.ai')
})

test('a client with a fixed identifier is known by the site shipped with it', () => {
  assert.equal(clientDomain('cursor', 'https://cursor.com'), 'cursor.com')
})

test('no domain is shown for a client that has no web address', () => {
  assert.equal(clientDomain('cursor'), null)
  assert.equal(clientDomain('cursor', 'javascript:alert(1)'), null)
})
