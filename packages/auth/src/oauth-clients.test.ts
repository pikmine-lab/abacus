import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import type { GenericEndpointContext } from 'better-auth'
import { auth } from './auth.ts'
import { type PreregisteredClient, preregisteredClientDiscovery } from './oauth-clients.ts'

const CLIENT_ID = 'probe-client'

const declaring = (redirectUri: string): PreregisteredClient[] => [
  {
    clientId: CLIENT_ID,
    metadata: {
      client_name: 'Probe',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
    },
    source: 'https://example.com',
    checkedOn: '2026-01-01',
  },
]

const { adapter } = await auth.$context
// All a discovery reads of the request is the server's own context.
const request = { context: await auth.$context } as GenericEndpointContext
const byClientId = [{ field: 'clientId', value: CLIENT_ID }]
const stored = () =>
  adapter.findOne<{ id: string; clientId: string; redirectUris: string[]; disabled: boolean }>({
    model: 'oauthClient',
    where: byClientId,
  })

beforeEach(async () => {
  await adapter.deleteMany({ model: 'oauthClientResource', where: byClientId })
  await adapter.deleteMany({ model: 'oauthClient', where: byClientId })
})
after(() => auth.options.database.end())

test('a pre-registered client is created under its own client_id the first time it is used', async () => {
  const discovery = preregisteredClientDiscovery(declaring('http://localhost:1/callback'))

  const client = await discovery.resolve(request, CLIENT_ID, null)

  assert.equal(client?.clientId, CLIENT_ID)
  assert.deepEqual((await stored())?.redirectUris, ['http://localhost:1/callback'])
})

test('a corrected redirect URI reaches the row already stored, which stays disabled if it was', async () => {
  const old = preregisteredClientDiscovery(declaring('http://localhost:1/callback'))
  const created = await old.resolve(request, CLIENT_ID, null)
  assert.ok(created)
  await adapter.update({ model: 'oauthClient', where: byClientId, update: { disabled: true } })

  const corrected = preregisteredClientDiscovery(declaring('http://localhost:2/callback'))
  await corrected.resolve(request, CLIENT_ID, { ...created, disabled: true })

  const row = await stored()
  assert.deepEqual(row?.redirectUris, ['http://localhost:2/callback'])
  assert.equal(row?.disabled, true)
  assert.equal(await adapter.count({ model: 'oauthClient', where: byClientId }), 1)
})

test('a client already brought up to date in this process is answered as it is stored', async () => {
  const discovery = preregisteredClientDiscovery(declaring('http://localhost:1/callback'))
  const created = await discovery.resolve(request, CLIENT_ID, null)

  assert.equal(await discovery.resolve(request, CLIENT_ID, created), created)
})
