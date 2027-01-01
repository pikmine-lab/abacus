import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { after, test } from 'node:test'
import { contextFor, createAccount, createActor, declareMovement } from '@abacus/application'
import { auth } from '@abacus/auth'
import { closeDb, db } from '@abacus/core/db'
import { assertTestDatabase } from '@abacus/test-harness/database'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

// Next gives a route the headers of its request, and compiles the application:
// this is all that is replaced. The words and the language come from the same
// next-intl, configured by the same `src/i18n/request.ts`, as on the server.
const src = new URL('../../../', import.meta.url)
const fake = (source: string) => ({
  url: `data:text/javascript,${encodeURIComponent(source)}`,
  shortCircuit: true,
})
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'next/headers') return fake('export const headers = async () => globalThis.testHeaders')
    if (specifier === 'next/navigation') return fake('export const redirect = () => {}')
    if (specifier === 'next-intl/server')
      return next(specifier, { ...context, conditions: [...context.conditions, 'react-server'] })
    if (specifier === 'next-intl/config') return next(new URL('i18n/request.ts', src).href, context)
    if (specifier.startsWith('@/')) {
      const [file, folder] = ['.ts', '/index.ts'].map((end) => new URL(`${specifier.slice(2)}${end}`, src))
      return next((existsSync(file!) ? file! : folder!).href, context)
    }
    if (specifier.endsWith('.json')) {
      const importAttributes = { type: 'json' }
      return { ...next(specifier, { ...context, importAttributes }), importAttributes }
    }
    return next(specifier, context)
  },
})
const { POST } = await import('./route.ts')

after(async () => {
  await auth.options.database.end()
  await closeDb()
})

/** Signs a new person up, and makes the requests that follow theirs. */
async function signedIn() {
  const body = { name: 'Camille', email: `${randomUUID()}@test.local`, password: 'long-enough' }
  const { headers, response } = await auth.api.signUpEmail({ body, returnHeaders: true })
  const cookie = headers
    .getSetCookie()
    .map((set) => set.split(';')[0])
    .join('; ')
  Object.assign(globalThis, { testHeaders: new Headers({ cookie, 'accept-language': 'fr' }) })
  return await contextFor(response.user.id)
}

/** The first page of every movement, as the route answers it, and the queries it took. */
async function firstPage() {
  const { options } = db()
  const { debug } = options
  const sent: string[] = []
  options.debug = (_connection, query) => {
    // What the driver asks on each connection it opens.
    if (!query.includes('pg_catalog.pg_type')) sent.push(query)
  }
  try {
    const response = await POST(new Request('http://127.0.0.1/api/movements', { method: 'POST', body: '{}' }))
    assert.equal(response.status, 200)
    const { rows } = (await response.json()) as { rows: { paysBack: string | null }[] }
    return { paidBack: rows.flatMap(({ paysBack }) => paysBack ?? []), queries: sent.length }
  } finally {
    options.debug = debug
  }
}

test('a page of the list takes the same number of queries however many refunds it holds', async () => {
  const person = await signedIn()
  const account = await createAccount(person, { name: 'Compte courant', behavior: 'payment' })
  const shop = await createActor(person, { name: 'Le Bistrot' })
  const lea = await createActor(person, { name: 'Léa' })
  /** Meals shared with Léa, each paid back on the spot. */
  const share = async (meals: number) => {
    for (let meal = 0; meal < meals; meal++)
      await declareMovement(person, {
        happenedOn: '2026-10-05',
        amount: '30',
        sourceAccountId: account.id,
        targetActor: { id: shop.id },
        refundShares: [{ debtor: { id: lea.id }, amount: '15' }],
        refundedNow: true,
      })
  }

  await share(2)
  const few = await firstPage()
  assert.deepEqual(few.paidBack, Array(2).fill('Part de Léa · Le Bistrot du 05/10/26'))
  await share(18)
  const many = await firstPage()
  assert.equal(many.paidBack.length, 20)
  assert.equal(many.queries, few.queries)
})
