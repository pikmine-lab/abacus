import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { contextFor, Refusal } from '@abacus/application'
import { db } from '@abacus/core/db'
import { createActor } from '@abacus/core/services/actors'
import { createActivity } from '@abacus/core/services/catalog'
import { listInvoices } from '@abacus/core/services/invoices'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { AuthInfo } from '@modelcontextprotocol/server'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { seedUser, setupDb, teardownDb, truncateAll } from '../../../../packages/core/test/helpers.ts'
import { userIdOf } from '../auth.ts'
import { REFUSALS } from '../refusals.ts'
import { buildServer } from '../server.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

async function declareInvoices(userId: string, invoices: Record<string, unknown>[]) {
  const authInfo: AuthInfo = { token: 'test', clientId: userId, scopes: ['mcp'], extra: { userId } }
  const handler = createMcpHandler(async ({ authInfo: info }) =>
    buildServer(await contextFor(userIdOf(info))),
  )
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://in-process.test/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init), { authInfo }),
    }),
  )
  const reply = (await client.callTool({ name: 'declare_invoices', arguments: { invoices } })) as {
    isError?: boolean
    content: { text: string }[]
  }
  const text = reply.content[0]!.text
  assert.equal(reply.isError ?? false, false, text)
  return JSON.parse(text) as {
    results: { index: number; ok: boolean; error?: string }[]
    declared: number
    failed: number
  }
}

test('declare_invoices records the lines around those refused, by the old code or by the application layer', async (t) => {
  const userId = await seedUser()
  await createActivity(userId, { name: 'Freelance', kind: 'business', startedOn: '2026-01-01' })
  await createActor(userId, { name: 'Studio Nord' })
  const invoice = (reference: string, activity = 'Freelance') => ({
    activity,
    client: 'Studio Nord',
    reference,
    issuedOn: '2026-03-01',
    baseAmount: 100,
  })
  // One transaction a line: the second is refused the way a migrated gesture refuses.
  const { mock } = t.mock.method(db(), 'begin')
  mock.mockImplementationOnce(() => Promise.reject(new Refusal('bad_currency', 'for developers')), 1)

  const { results, declared, failed } = await declareInvoices(userId, [
    invoice('F-1'),
    invoice('F-2'),
    invoice('F-3', 'Nowhere'),
    invoice('F-4'),
  ])

  assert.deepEqual([declared, failed], [2, 2])
  assert.deepEqual(results[1], { index: 1, ok: false, error: REFUSALS.bad_currency })
  assert.match(results[2]?.error ?? '', /Nowhere/)
  assert.deepEqual((await listInvoices(userId)).map(({ reference }) => reference).sort(), ['F-1', 'F-4'])
})
