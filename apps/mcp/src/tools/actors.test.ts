import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { contextFor } from '@abacus/application'
import { createActivity } from '@abacus/core/services/catalog'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { type AuthInfo, createMcpHandler } from '@modelcontextprotocol/server'
import { seedUser, setupDb, teardownDb, truncateAll } from '../../../../packages/core/test/helpers.ts'
import { userIdOf } from '../auth.ts'
import { REFUSALS } from '../refusals.ts'
import { buildServer } from '../server.ts'

before(setupDb)
beforeEach(truncateAll)
after(teardownDb)

/** Calls manage_actors as a client does, and gives the text it answers. */
async function manage(userId: string, args: Record<string, unknown>) {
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
  const reply = (await client.callTool({ name: 'manage_actors', arguments: args })) as {
    isError?: boolean
    content: { text: string }[]
  }
  const text = reply.content[0]?.text ?? ''
  return { refused: reply.isError ?? false, text }
}

const answer = async (userId: string, args: Record<string, unknown>) => {
  const { refused, text } = await manage(userId, args)
  assert.equal(refused, false, text)
  return JSON.parse(text)
}

test('each gesture on an actor answers with what it wrote', async () => {
  const userId = await seedUser()
  await createActivity(userId, { name: 'Freelance' })

  const created = await answer(userId, { action: 'create', name: 'ACME', aliases: ['Acme SAS'] })
  assert.deepEqual(created, { actorId: created.actorId, name: 'ACME' })
  assert.deepEqual(await answer(userId, { action: 'add_alias', actor: 'acme sas', alias: 'ACME Corp' }), {
    actor: 'ACME',
    alias: 'ACME Corp',
  })
  const update = { action: 'update', actor: 'ACME', newName: 'Acme', activity: 'Freelance' }
  assert.deepEqual(await answer(userId, { ...update, note: 'pays late', invoiceVatRate: 20 }), {
    actorId: created.actorId,
    name: 'Acme',
    invoiceVatRate: 20,
    movementsLeftBehind: 0,
  })
  await answer(userId, { action: 'create', name: 'Akme' })
  assert.deepEqual(await answer(userId, { action: 'merge', keep: 'Acme', absorb: 'Akme' }), {
    kept: 'Acme',
    absorbed: 'Akme',
    note: '"Akme" is now an alias of "Acme".',
  })
  assert.deepEqual(await answer(userId, { action: 'list' }), [
    {
      name: 'Acme',
      aliases: ['ACME Corp', 'Acme SAS', 'Akme'],
      activity: 'Freelance',
      note: 'pays late',
      invoiceVatRate: 20,
    },
  ])
})

test('a refusal says what to do next, with the name searched and the close ones when none answers', async () => {
  const userId = await seedUser()
  await answer(userId, { action: 'create', name: 'Glovo', aliases: ['glv'] })
  await answer(userId, { action: 'create', name: 'Uber Eats' })
  const refusal = async (args: Record<string, unknown>) => {
    const { refused, text } = await manage(userId, args)
    assert.equal(refused, true, text)
    return text
  }

  const unknown =
    'Unknown actor "Glov". Close existing names: Glovo. Reuse one of them (and record "Glov" as an alias via manage_actors), or retry with createUnknownActors: true to create it.'
  for (const args of [
    { action: 'update', actor: 'Glov', newName: 'Other' },
    { action: 'add_alias', actor: 'Glov', alias: 'Other' },
    { action: 'merge', keep: 'Uber Eats', absorb: 'Glov' },
  ])
    assert.equal(await refusal(args), unknown, args.action)

  // What no actor can be called is a name like any other to whoever typed it.
  for (const name of ['   ', 'x'.repeat(201)])
    assert.equal(
      await refusal({ action: 'preview_reattach', actor: name }),
      `Unknown actor "${name}" and nothing close to it. Retry with createUnknownActors: true to create it, or create it first via manage_actors.`,
    )

  const noActivity =
    'No activity "Rental". Existing activities: none. Create it with manage_activities if intended.'
  assert.equal(await refusal({ action: 'create', name: 'New', activity: 'Rental' }), noActivity)
  assert.equal(await refusal({ action: 'update', actor: 'Glovo', activity: 'Rental' }), noActivity)

  assert.equal(await refusal({ action: 'create', name: 'GLV', aliases: ['glv'] }), REFUSALS.actor_exists)
  assert.equal(
    await refusal({ action: 'update', actor: 'Glovo', newName: 'uber eats' }),
    REFUSALS.actor_exists,
  )
  assert.equal(await refusal({ action: 'add_alias', actor: 'Uber Eats', alias: 'GLV' }), REFUSALS.alias_taken)
  assert.equal(await refusal({ action: 'merge', keep: 'Glovo', absorb: 'glv' }), REFUSALS.merge_self)
})
