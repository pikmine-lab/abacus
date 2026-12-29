import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, mock, test } from 'node:test'
import { auth } from '@abacus/auth'
import { listAuthorizations, revokeAuthorization } from '@abacus/auth/authorizations'
import { authIssuer, MCP_SCOPE, PREREGISTERED_CLIENT_IDS } from '@abacus/auth/oauth'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { setupDb, teardownDb, truncateAll } from '../../../packages/core/test/helpers.ts'
import { createApp, MAX_REQUEST_BYTES } from './app.ts'
import { protect } from './auth.ts'
import { MAX_TOOL_INPUT_ELEMENTS } from './server.ts'

/**
 * The whole authorization flow a client runs, against the real authorization
 * server and the real token check: the web app's auth routes are served on
 * PUBLIC_URL (the MCP server fetches the signing keys there), and the client
 * is Cursor's pre-registered one, so it goes through the same discovery as in
 * production.
 */

const PUBLIC_URL = process.env.PUBLIC_URL as string
const MCP_URL = process.env.MCP_URL as string
const ISSUER = authIssuer(PUBLIC_URL)
const CLIENT_ID = PREREGISTERED_CLIENT_IDS.cursor

let authServer: Server

before(async () => {
  await setupDb()
  authServer = createServer(toNodeHandler({ fetch: (request) => auth.handler(request) }) as never)
  await new Promise<void>((resolve) =>
    authServer.listen(Number(new URL(PUBLIC_URL).port), '127.0.0.1', resolve),
  )
})
beforeEach(truncateAll)
after(async () => {
  await new Promise((resolve) => authServer.close(resolve))
  await teardownDb()
})

async function signUp(): Promise<{ cookie: string; userId: string }> {
  const response = await fetch(`${ISSUER}/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PUBLIC_URL },
    body: JSON.stringify({
      name: 'Ada',
      email: `ada-${randomBytes(4).toString('hex')}@test.local`,
      password: 'correct-horse-battery',
    }),
  })
  assert.equal(response.status, 200, await response.clone().text())
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ')
  const { user } = (await response.json()) as { user: { id: string } }
  return { cookie, userId: user.id }
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/** Runs authorize then consent, as the browser does, and returns the code. */
async function authorize(
  cookie: string,
  redirectUri: string,
  challenge: string,
  clientId: string = CLIENT_ID,
): Promise<string> {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: `${MCP_SCOPE} offline_access`,
    state: 'state-1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: MCP_URL,
  })
  const authorizeResponse = await fetch(`${ISSUER}/oauth2/authorize?${query}`, {
    headers: { cookie },
    redirect: 'manual',
  })
  // A fetch gets the redirect as JSON, a navigation as a 302.
  const location =
    authorizeResponse.status === 200
      ? ((await authorizeResponse.json()) as { url: string }).url
      : authorizeResponse.headers.get('location')
  const consentUrl = new URL(location ?? '', PUBLIC_URL)
  assert.equal(
    consentUrl.pathname,
    '/consent',
    `authorize answered ${authorizeResponse.status} ${consentUrl}`,
  )

  const consent = await fetch(`${ISSUER}/oauth2/consent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: PUBLIC_URL },
    body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
  })
  const { url } = (await consent.json()) as { url: string }
  const back = new URL(url)
  assert.equal(`${back.origin}${back.pathname}`, redirectUri)
  assert.equal(back.searchParams.get('state'), 'state-1')
  return back.searchParams.get('code') as string
}

async function token(body: Record<string, string>): Promise<Response> {
  return fetch(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, resource: MCP_URL, ...body }),
  })
}

async function connect(cookie: string, redirectUri = 'http://localhost:8787/callback') {
  const { verifier, challenge } = pkce()
  const code = await authorize(cookie, redirectUri, challenge)
  const response = await token({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  })
  assert.equal(response.status, 200, await response.clone().text())
  return (await response.json()) as { access_token: string; refresh_token?: string; expires_in: number }
}

/** The token check alone, answering with the user it let through. */
const whoAmI = protect(async (_request, authInfo) => Response.json(authInfo.extra))

function mcpRequest(accessToken?: string): Request {
  return new Request(MCP_URL, {
    method: 'POST',
    headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
  })
}

test('a client gets a short access token for the MCP endpoint, and the MCP server accepts it', async () => {
  const { cookie, userId } = await signUp()
  const tokens = await connect(cookie)

  // Ten minutes bound a token's life; a revocation cuts it at once anyway.
  assert.equal(tokens.expires_in, 600)
  assert.ok(tokens.refresh_token, 'offline_access yields a refresh token')

  const response = await whoAmI(mcpRequest(tokens.access_token))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { userId })
})

test('without a token the MCP server answers 401 and points to its metadata', async () => {
  const response = await whoAmI(mcpRequest())
  assert.equal(response.status, 401)
  const challenge = response.headers.get('www-authenticate') ?? ''
  assert.match(challenge, /^Bearer /)
  assert.ok(
    challenge.includes(
      `resource_metadata="${new URL(MCP_URL).origin}/.well-known/oauth-protected-resource/mcp"`,
    ),
    challenge,
  )

  const forged = await whoAmI(mcpRequest('not-a-token'))
  assert.equal(forged.status, 401)
})

test('the protected resource metadata names the authorization server', async () => {
  const server = createApp().listen(0, '127.0.0.1')
  try {
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as AddressInfo
    const response = await fetch(`http://127.0.0.1:${port}/.well-known/oauth-protected-resource/mcp`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      resource: MCP_URL,
      resource_name: 'abacus',
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
      scopes_supported: [MCP_SCOPE],
    })
  } finally {
    server.close()
  }
})

test('the authorization server offers metadata documents and public clients, and no registration', async () => {
  const response = await fetch(`${ISSUER}/.well-known/oauth-authorization-server`)
  const metadata = (await response.json()) as Record<string, unknown>
  assert.equal(metadata.issuer, ISSUER)
  assert.equal(metadata.client_id_metadata_document_supported, true)
  assert.ok((metadata.token_endpoint_auth_methods_supported as string[]).includes('none'))
  assert.equal(metadata.registration_endpoint, undefined)
  assert.ok((metadata.scopes_supported as string[]).includes('offline_access'))
})

// A native client listens on whatever port the system gives it and registers
// its redirect without one, or with another.
test('a loopback redirect is accepted on any port', async () => {
  const { cookie } = await signUp()
  const tokens = await connect(cookie, 'http://localhost:51234/callback')
  assert.ok(tokens.access_token)
})

test('revoking an authorization stops its refresh token at once', async () => {
  const { cookie, userId } = await signUp()
  const tokens = await connect(cookie)
  const headers = new Headers({ cookie })

  const [authorization] = await listAuthorizations(userId, headers)
  assert.equal(authorization?.name, 'Cursor')
  assert.equal(authorization?.domain, 'cursor.com')

  await revokeAuthorization(userId, authorization.consentId, headers)
  // A second click, or another tab, finds nothing left to revoke.
  await revokeAuthorization(userId, authorization.consentId, headers)

  assert.deepEqual(await listAuthorizations(userId, headers), [])
  const refreshed = await token({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token as string,
  })
  assert.equal(refreshed.status, 400)
})

test('a revoked client keeps the access token it holds until it expires, the authorization server alone cutting it off', async () => {
  const { cookie, userId } = await signUp()
  const tokens = await connect(cookie)
  const headers = new Headers({ cookie })
  const [authorization] = await listAuthorizations(userId, headers)
  await revokeAuthorization(userId, authorization!.consentId, headers)

  assert.equal((await whoAmI(mcpRequest(tokens.access_token))).status, 200)
})

test('each call answers for the person of its token, on the day it is in their time zone', async () => {
  // Noon in UTC on October 31st: November has started in Auckland, not in Europe.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-31T12:00:00Z') })
  const server = createApp().listen(0, '127.0.0.1')
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  try {
    const { cookie } = await signUp()
    const tokens = await connect(cookie)
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as AddressInfo
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
      }),
    )
    const call = async (name: string, args: Record<string, unknown>) => {
      const { content } = (await client.callTool({ name, arguments: args })) as {
        content: { text: string }[]
      }
      return JSON.parse(content[0]!.text)
    }
    const lastDayOfTheirMonth = async (timeZone: string) => {
      await call('manage_preferences', { action: 'update', timeZone })
      return (await call('get_balance_history', { account: 'Courant' })).days.at(-1).day
    }
    await call('manage_accounts', { action: 'create', name: 'Courant', behavior: 'payment' })
    assert.equal(await lastDayOfTheirMonth('Europe/Madrid'), '2026-10-31')
    assert.equal(await lastDayOfTheirMonth('Pacific/Auckland'), '2026-11-30')
  } finally {
    mock.timers.reset()
    await client.close()
    server.close()
  }
})

/** Serves the app on a free port for the time of `use`, given its MCP endpoint. */
async function serving(use: (url: string) => Promise<void>): Promise<void> {
  const server = createApp().listen(0, '127.0.0.1')
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve))
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`)
  } finally {
    server.close()
  }
}

type Reply = { isError?: boolean; text: string }

/** Authorizes a client for a new user, then lets `use` call the tools with its token. */
async function callingTools(
  use: (call: (name: string, args: Record<string, unknown>) => Promise<Reply>) => Promise<void>,
): Promise<void> {
  const tokens = await connect((await signUp()).cookie)
  await serving(async (url) => {
    const client = new Client({ name: 'test-client', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
      }),
    )
    try {
      await use(async (name, args) => {
        const reply = (await client.callTool({ name, arguments: args })) as {
          isError?: boolean
          content: { text: string }[]
        }
        return { isError: reply.isError, text: reply.content.map((c) => c.text).join('\n') }
      })
    } finally {
      await client.close()
    }
  })
}

test('the largest calls the tools are made for go through', async () => {
  await callingTools(async (call) => {
    const answer = async (name: string, args: Record<string, unknown>) => {
      const reply = await call(name, args)
      assert.ok(!reply.isError, reply.text)
      return JSON.parse(reply.text)
    }
    await answer('manage_accounts', { action: 'create', name: 'Compte courant', behavior: 'payment' })

    // A month-by-month plan over thirty years, restated whole with its ids.
    const { commitmentId } = await answer('declare_financing', {
      label: 'Maison',
      actor: 'Banque du Port',
      account: 'Compte courant',
      totalAmount: 360_000,
      installmentsTotal: 360,
      firstDueOn: '2026-01-05',
      createUnknownActor: true,
    })
    const plan = await answer('manage_financing_schedule', { action: 'show', commitment: commitmentId })
    const installments = plan.installments.map(
      ({ id, dueOn }: { id: string; dueOn: string }, index: number) => ({
        id,
        dueOn,
        amount: 1000.25 + (index % 2) / 2,
      }),
    )
    const revised = await answer('manage_financing_schedule', {
      action: 'revise',
      commitment: commitmentId,
      installments,
    })
    assert.equal(revised.installments.length, 360)

    // Several months of statements taken over in one batch, each line annotated.
    const { results } = await answer('declare_movements', {
      createUnknownActors: true,
      movements: Array.from({ length: 300 }, (_, index) => ({
        date: '2026-03-14',
        amount: 12.34 + index,
        type: 'expense',
        account: 'Compte courant',
        actor: 'Supermarché du Port',
        ghost: false,
        month: '2026-03',
        note: `Paiement par carte, ligne ${index} du relevé, courses de la semaine et entretien`,
      })),
    })
    assert.equal(results.filter((line: { ok: boolean }) => line.ok).length, 300)
  })
})

test('a call with more values than any tool needs is refused by name, and the next one is served', async () => {
  await callingTools(async (call) => {
    const accounts = Array.from({ length: MAX_TOOL_INPUT_ELEMENTS }, () => 'x')
    const refused = await call('manage_activities', { action: 'set_accounts', accounts })
    assert.equal(refused.isError, true)
    assert.match(refused.text, /manage_activities.*more than the maximum of 5000 elements/)

    assert.ok(!(await call('manage_accounts', { action: 'list' })).isError)
  })
})

test('a request over the size limit is answered 413 as a JSON-RPC error, whatever its content type', async () => {
  await serving(async (url) => {
    const post = (contentType: string, bytes: number) =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': contentType, accept: 'application/json, text/event-stream' },
        body: JSON.stringify('x'.repeat(bytes - 2)),
      })
    for (const contentType of ['application/json', 'text/plain']) {
      const refused = await post(contentType, MAX_REQUEST_BYTES + 1)
      assert.equal(refused.status, 413, contentType)
      const { jsonrpc, error } = (await refused.json()) as { jsonrpc: string; error: { message: string } }
      assert.equal(jsonrpc, '2.0')
      assert.match(error.message, /102400 bytes/)
    }
    // Within the limit, the request reaches the token check.
    assert.equal((await post('text/plain', MAX_REQUEST_BYTES)).status, 401)
  })
})
