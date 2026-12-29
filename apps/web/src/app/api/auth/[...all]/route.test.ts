import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, mock, test } from 'node:test'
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

/** The id of an account, read once signed in with it. */
async function idOf(email: string): Promise<string> {
  const { user } = await auth.api.signInEmail({ body: { email, password: 'long-enough' } })
  return user.id
}

/** The time zone of an account. */
async function timeZoneOf(email: string): Promise<string> {
  return (await contextFor(await idOf(email))).timeZone
}

/** The events `work` logs, and everything it wrote on the way. */
async function logged(work: () => Promise<void>): Promise<{ events: unknown[]; written: string }> {
  const write = mock.method(process.stderr, 'write', () => true)
  try {
    await work()
    const lines = write.mock.calls.map(({ arguments: [line] }) => String(line))
    return {
      events: lines.filter((line) => line.startsWith('{"event"')).map((line) => JSON.parse(line)),
      written: lines.join(''),
    }
  } finally {
    write.mock.restore()
  }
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

// Without it nobody would know that accounts are dated in the wrong time zone.
test('a time zone that is not saved is logged by the person and the refusal, never by what was received', async () => {
  for (const [timeZone, code] of [
    ['Mars/Olympus', 'invalid_time_zone'],
    ['+02:00', 'invalid_time_zone'],
    ['x'.repeat(65), 'invalid_input'],
  ] as const) {
    let email = ''
    const { events, written } = await logged(async () => {
      const signedUp = await signUp({ timeZone })
      assert.equal(signedUp.response.status, 200, timeZone)
      email = signedUp.email
    })

    assert.deepEqual(events, [{ event: 'sign_up_time_zone_not_saved', userId: await idOf(email), code }])
    assert.equal(written.includes(timeZone), false, timeZone)
    assert.equal(written.includes(email), false, timeZone)
  }
})

test('a time zone that fails for another reason is logged too, and the account is created', async () => {
  let email = ''
  process.env.DEFAULT_TIME_ZONE = 'Nowhere/Known'
  const { events, written } = await logged(async () => {
    const signedUp = await signUp({ timeZone: 'Pacific/Auckland' })
    assert.equal(signedUp.response.status, 200)
    email = signedUp.email
  }).finally(() => {
    process.env.DEFAULT_TIME_ZONE = INSTANCE
  })

  assert.deepEqual(events, [{ event: 'sign_up_time_zone_not_saved', userId: await idOf(email) }])
  assert.equal(written.includes('Nowhere/Known'), false)
})

test('an account whose time zone is saved, or whose browser names none, logs nothing', async () => {
  const { events } = await logged(async () => {
    await signUp({ timeZone: 'Pacific/Auckland' })
    await signUp({})
  })
  assert.deepEqual(events, [])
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
