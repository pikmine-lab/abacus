import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, test } from 'node:test'
import { auth } from './auth.ts'
import { authIssuer, MCP_SCOPE, PREREGISTERED_CLIENT_IDS } from './oauth.ts'

after(() => auth.options.database.end())

test('a signed-out person who authorizes an AI client is sent to the sign-in page', async () => {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: PREREGISTERED_CLIENT_IDS.cursor,
    redirect_uri: 'http://localhost:8787/callback',
    scope: `${MCP_SCOPE} offline_access`,
    state: 'state-1',
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
    resource: process.env.MCP_URL as string,
  })
  const issuer = authIssuer(process.env.PUBLIC_URL as string)

  const response = await auth.handler(new Request(`${issuer}/oauth2/authorize?${query}`))

  assert.equal(response.status, 302, await response.clone().text())
  const signIn = new URL(response.headers.get('location') ?? '', issuer)
  assert.equal(signIn.pathname, '/login')
  assert.equal(signIn.searchParams.get('client_id'), PREREGISTERED_CLIENT_IDS.cursor)
})

// Two copies would each have their own APIError, which the plugin tells apart with `instanceof` to
// decide what a client is answered. Without the zod version this package pins, pnpm installs two.
test('Better Auth and its OAuth plugin run on the same copy of their core', () => {
  const fromHere = createRequire(import.meta.url)
  const coreOf = (name: string) => createRequire(fromHere.resolve(name)).resolve('@better-auth/core/error')

  assert.equal(coreOf('@better-auth/oauth-provider'), coreOf('better-auth'))
})
