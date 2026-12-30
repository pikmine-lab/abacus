import assert from 'node:assert/strict'
import test from 'node:test'
import { returnPath } from './return-path.ts'

test('a page of the application is come back to as it was asked', () => {
  for (const path of [
    '/',
    '/movements',
    '/activity?activity=1&from=overview',
    '/accounts/cards/1#statement-2',
  ])
    assert.equal(returnPath(path, '/fallback'), path)
})

test('anything else comes back to the page of the action', () => {
  for (const asked of [
    '',
    'movements',
    '//example.test',
    '///example.test',
    '/\\example.test',
    '\\\\example.test',
    '/\t/example.test',
    '/\n/example.test',
    '/movements\r\n',
    '/movements\u0000',
    'https://example.test/movements',
    'https:example.test',
    'javascript:alert(1)',
  ])
    assert.equal(returnPath(asked, '/fallback'), '/fallback', JSON.stringify(asked))
})
