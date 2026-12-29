import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { auth } from './auth.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const { database } = auth.options

beforeEach(() => database.query('truncate auth_oauth_client, auth_user cascade'))
after(() => database.end())

const PUBLIC_URL = process.env.PUBLIC_URL as string

/** Sends a request to the auth routes as the web app serves them. */
function send(method: string, path: string, body?: unknown, cookie = ''): Promise<Response> {
  return auth.handler(
    new Request(`${PUBLIC_URL}/api/auth${path}`, {
      method,
      headers: { origin: PUBLIC_URL, cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
  )
}

/** Signs a person up and answers their session cookie and id. */
async function signedUp(): Promise<{ cookie: string; userId: string }> {
  const response = await send('POST', '/sign-up/email', {
    name: 'Ada',
    email: 'ada@test.local',
    password: 'correct-horse-battery',
  })
  assert.equal(response.status, 200, await response.clone().text())
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')
  // A refusal below is then about the person's rights, not about a missing session.
  const session = (await (await send('GET', '/get-session', undefined, cookie)).json()) as {
    user: { id: string }
  } | null
  assert.ok(session, 'the person is signed in')
  return { cookie, userId: session.user.id }
}

const CLIENT_ID = 'client-of-ada'
const RESOURCE = `/admin/oauth2/resources/${encodeURIComponent(process.env.MCP_URL as string)}`

/** A confidential client in the person's name, so no route can refuse them for not owning it. */
async function clientOwnedBy(userId: string): Promise<void> {
  await database.query(
    `insert into auth_oauth_client
      ("id", "clientId", "clientSecret", "userId", "name", "redirectUris", "tokenEndpointAuthMethod",
       "applicationType", "grantTypes", "responseTypes", "createdAt", "updatedAt")
    values
      ('row-1', $1, 'hashed', $2, 'Ada', '["https://client.test/callback"]', 'client_secret_basic',
       'web', '["authorization_code"]', '["code"]', now(), now())`,
    [CLIENT_ID, userId],
  )
}

const clientRows = async () => (await database.query('select * from auth_oauth_client order by id')).rows

const newClient = { client_name: 'Other', redirect_uris: ['https://other.test/callback'] }
const newKeys = {
  client_assertion: 'assertion',
  client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
  jwks: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' }] },
}
const change = { client_id: CLIENT_ID, update: { client_name: 'Renamed' } }

const routes: { method: string; path: string; body?: unknown; answers: number[] }[] = [
  { method: 'POST', path: '/oauth2/create-client', body: newClient, answers: [401] },
  { method: 'POST', path: '/oauth2/update-client', body: change, answers: [401] },
  { method: 'POST', path: '/oauth2/delete-client', body: { client_id: CLIENT_ID }, answers: [401] },
  { method: 'GET', path: `/oauth2/get-client?client_id=${CLIENT_ID}`, answers: [401] },
  { method: 'GET', path: '/oauth2/get-clients', answers: [401] },
  { method: 'POST', path: '/oauth2/client/rotate-secret', body: { client_id: CLIENT_ID }, answers: [401] },
  // Closed by an option of its own, or not served, depending on the version of Better Auth.
  { method: 'POST', path: '/oauth2/client/rotate-keys', body: newKeys, answers: [403, 404] },
  { method: 'POST', path: '/oauth2/register', body: newClient, answers: [403] },
  { method: 'POST', path: '/admin/oauth2/create-client', body: newClient, answers: [404] },
  { method: 'PATCH', path: '/admin/oauth2/update-client', body: change, answers: [404] },
  { method: 'GET', path: '/admin/oauth2/resources', answers: [404] },
  {
    method: 'POST',
    path: '/admin/oauth2/resources',
    body: { identifier: 'https://other.test/mcp', name: 'Other' },
    answers: [404],
  },
  { method: 'GET', path: RESOURCE, answers: [404] },
  { method: 'PATCH', path: RESOURCE, body: { name: 'Renamed' }, answers: [404] },
  { method: 'DELETE', path: RESOURCE, answers: [404] },
  { method: 'POST', path: `${RESOURCE}/clients/${CLIENT_ID}`, body: {}, answers: [404] },
  { method: 'DELETE', path: `${RESOURCE}/clients/${CLIENT_ID}`, answers: [404] },
]

for (const { method, path, body, answers } of routes) {
  test(`a signed-in person manages no OAuth client: ${method} ${path.split('?')[0]}`, async () => {
    const { cookie, userId } = await signedUp()
    await clientOwnedBy(userId)
    const before = await clientRows()

    const response = await send(method, path, body, cookie)

    assert.ok(answers.includes(response.status), `answered ${response.status}`)
    assert.deepEqual(await clientRows(), before)
  })
}
