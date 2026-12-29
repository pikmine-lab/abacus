import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { contextFor } from '@abacus/application'
import { auth } from '@abacus/auth'
import { authIssuer, MCP_SCOPE, PREREGISTERED_CLIENT_IDS } from '@abacus/auth/oauth'
import { closeDb } from '@abacus/core/db'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { POST } from './route.ts'

/**
 * An account starts on the time zone its browser names. Creating it never
 * depends on that name: missing or refused, the account is there and stays on
 * the time zone of the instance.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const INSTANCE = 'America/Sao_Paulo'
process.env.DEFAULT_TIME_ZONE = INSTANCE
const issuer = authIssuer(process.env.PUBLIC_URL as string)

after(async () => {
  await auth.options.database.end()
  await closeDb()
})

/** Signs up a new person, as the browser does it. */
async function signUp({
  timeZone,
  email = `${randomUUID()}@test.local`,
  ...more
}: {
  timeZone?: string
  email?: string
  oauth_query?: string
}): Promise<{ response: Response; email: string }> {
  const headers = new Headers({
    'content-type': 'application/json',
    origin: new URL(issuer).origin,
    'sec-fetch-mode': 'cors',
  })
  if (timeZone !== undefined) headers.set('x-time-zone', timeZone)
  const response = await POST(
    new Request(`${issuer}/sign-up/email`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Camille', email, password: 'long-enough', ...more }),
    }),
  )
  return { response, email }
}

/** The time zone of an account, read once signed in with it. */
async function timeZoneOf(email: string): Promise<string> {
  const { user } = await auth.api.signInEmail({ body: { email, password: 'long-enough' } })
  return (await contextFor(user.id)).timeZone
}

test('an account starts on the time zone of its browser', async () => {
  const { response, email } = await signUp({ timeZone: 'Pacific/Auckland' })

  assert.equal(response.status, 200)
  assert.equal(((await response.json()) as { user: { email: string } }).user.email, email)
  assert.equal(await timeZoneOf(email), 'Pacific/Auckland')
})

test('an account whose browser names no time zone stays on the one of the instance', async () => {
  const { response, email } = await signUp({})

  assert.equal(response.status, 200)
  assert.equal(await timeZoneOf(email), INSTANCE)
})

test('a refused time zone never prevents an account from being created', async () => {
  for (const timeZone of ['Mars/Olympus', 'UTC+2', '', 'x'.repeat(65)]) {
    const { response, email } = await signUp({ timeZone })

    assert.equal(response.status, 200, timeZone)
    assert.ok(response.headers.getSetCookie().length > 0, timeZone)
    assert.equal(await timeZoneOf(email), INSTANCE, timeZone)
  }
})

// The answer then says where the authorization goes next, and no longer who signed up.
test('an account created on the way to an AI client starts on the time zone of its browser', async () => {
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
  const authorize = await auth.handler(new Request(`${issuer}/oauth2/authorize?${query}`))
  const signIn = new URL(authorize.headers.get('location') ?? '', issuer)

  const { response, email } = await signUp({
    timeZone: 'Pacific/Auckland',
    oauth_query: signIn.search.slice(1),
  })

  assert.equal(((await response.json()) as { redirect?: boolean }).redirect, true)
  assert.equal(await timeZoneOf(email), 'Pacific/Auckland')
})

test('signing up with the email of someone else leaves their time zone alone', async () => {
  const { email } = await signUp({ timeZone: 'Pacific/Auckland' })

  const { response } = await signUp({ timeZone: 'America/New_York', email })

  assert.equal(response.status, 422)
  assert.equal(await timeZoneOf(email), 'Pacific/Auckland')
})
