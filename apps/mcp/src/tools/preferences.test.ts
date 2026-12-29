import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { contextFor, setTimeZone } from '@abacus/application'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { seedUser, setupDb, teardownDb, truncateAll } from '../../../../packages/core/test/helpers.ts'
import { REFUSALS } from '../refusals.ts'
import { buildServer } from '../server.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

/** Calls manage_preferences for that person, each call making its context as the server does. */
async function preferencesOf(userId: string) {
  const handler = createMcpHandler(async () => buildServer(await contextFor(userId)))
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://in-process.test/mcp'), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  )
  return async (args: Record<string, unknown>) => {
    const reply = (await client.callTool({ name: 'manage_preferences', arguments: args })) as {
      isError?: boolean
      content: { text: string }[]
      _meta?: { code?: string }
    }
    const text = reply.content.map((c) => c.text).join('\n')
    return { refused: reply.isError === true, code: reply._meta?.code, text }
  }
}

test('a time zone is settled under its canonical name, and says so in the answer', async () => {
  const manage = await preferencesOf(await seedUser())
  for (const [given, kept] of [
    ['Europe/Madrid', 'Europe/Madrid'],
    ['UTC', 'UTC'],
    ['pacific/auckland', 'Pacific/Auckland'],
  ]) {
    const updated = await manage({ action: 'update', timeZone: given })
    assert.equal(updated.refused, false, updated.text)
    const expected = { reading: 'cash', rankingView: 'strip', language: null, timeZone: kept }
    assert.deepEqual(JSON.parse(updated.text), expected)
    assert.deepEqual(JSON.parse((await manage({ action: 'show' })).text), expected)
  }
})

test('a refused time zone says what to pass, carries its code and leaves every preference as it was', async () => {
  const user = await seedUser()
  await setTimeZone(await contextFor(user), { timeZone: 'Europe/Madrid' })
  const manage = await preferencesOf(user)
  for (const [timeZone, code] of [
    ['Mars/Olympus', 'invalid_time_zone'],
    ['UTC+2', 'invalid_time_zone'],
    ['+01:00', 'invalid_time_zone'],
    ['', 'invalid_time_zone'],
    ['x'.repeat(65), 'invalid_input'],
  ] as const) {
    assert.deepEqual(
      await manage({ action: 'update', reading: 'accrual', rankingView: 'bars', language: 'en', timeZone }),
      { refused: true, code, text: REFUSALS[code] },
    )
  }
  assert.deepEqual(JSON.parse((await manage({ action: 'show' })).text), {
    reading: 'cash',
    rankingView: 'strip',
    language: null,
    timeZone: 'Europe/Madrid',
  })
})

test('an update that settles nothing is refused, and names what can be settled', async () => {
  const manage = await preferencesOf(await seedUser())
  const nothing = await manage({ action: 'update' })
  assert.equal(nothing.refused, true)
  assert.match(nothing.text, /reading .*rankingView .*language .*timeZone/)
})
