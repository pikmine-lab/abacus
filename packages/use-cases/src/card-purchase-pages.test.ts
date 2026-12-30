import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { type CaseUser, eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * The purchases on a card's page are read when they are asked for: those of a
 * validated statement once it is unfolded, all of them since they add up to its
 * total; those of an immediate card a page at a time. None is missing, none
 * keeps a former figure, and what did not load can be asked again.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session
/** Whom the tests that only read share. */
let reader: CaseUser

const API = '**/api/movements'
const IMMEDIATE = 130

const daysBefore = (day: string, days: number) =>
  new Date(Date.parse(day) - days * 86_400_000).toISOString().slice(0, 10)

/** Someone with cards of their own, which a test can change without another seeing it. */
async function someone(): Promise<CaseUser> {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  await arrange.createAccount({ name: 'Compte courant', opening: eur('0.00'), openedOn: '2026-01-01' })
  const card = { account: 'Compte courant', expiry: '2028-08' }
  await arrange.createCard({ ...card, name: 'Différée', debit: 'deferred', cutOffDay: 25, debitDay: 31 })
  await arrange.createCard({ ...card, name: 'Immédiate', debit: 'immediate' })
  await arrange.createCard({ ...card, name: 'Voyage', debit: 'immediate' })
  // Each worth its own amount, which tells it apart; the latest of a card or a statement the least.
  const buy = (name: string, on: string, amount: number) =>
    arrange.declareCardPurchase({ card: name, payee: 'Primeur', on, amount: eur(`${amount}.00`) })
  for (let n = 0; n < 3; n++) await buy('Différée', daysBefore('2026-04-20', n), 401 + n)
  for (let n = 0; n < 3; n++) await buy('Différée', daysBefore('2026-05-20', n), 501 + n)
  for (let n = IMMEDIATE - 1; n >= 0; n--) await buy('Immédiate', daysBefore('2026-06-14', n), 101 + n)
  // Of another card, among the oldest of the immediate one.
  await buy('Voyage', daysBefore('2026-06-14', IMMEDIATE - 5), 601)
  await arrange.validateStatement({ card: 'Différée', cutOff: '2026-04-25', debitedOn: '2026-04-30' })
  await preparation.close()
  return user
}

before(async () => {
  reader = await someone()
})

after(async () => {
  await preparationDriver().shutdown?.()
})

/**
 * The page of a card, in a browser of its own: a route one test holds back
 * never reaches the next. The tests run in any order: one that writes does it
 * as `someone` else.
 */
function onTheCard(
  card: string,
  name: string,
  body: (page: Session['page']) => Promise<void>,
  who: () => CaseUser | Promise<CaseUser> = () => reader,
) {
  test(name, async () => {
    session = await signedInPage(environment(), await who())
    const { page } = session
    try {
      await page.setViewportSize({ width: 1500, height: 900 })
      await page.goto(`${environment().webUrl}/accounts`)
      const link = page.getByRole('link').filter({ hasText: card }).first()
      if (!(await link.isVisible()))
        await page.locator('summary').filter({ hasText: 'Compte courant' }).click()
      await link.click()
      await page.getByRole('heading', { name: card }).waitFor()
      await body(page)
    } finally {
      await session.close()
    }
  })
}

type Within = Session['page'] | ReturnType<Session['page']['locator']>

const statementOf = (cutOff: string) =>
  session.page.locator('details').filter({ has: session.page.getByText(`Arrêté le ${cutOff}`) })

const purchase = (within: Within, amount: number) =>
  within.locator('[data-movement-row]:visible').filter({ hasText: `−${amount},00` })

/** The amounts on screen, one per purchase. */
const amounts = async (within: Within) =>
  (await within.locator('[data-movement-row]:visible').allInnerTexts()).map((text) =>
    Number(text.match(/−(\d+),00/)?.[1]),
  )

const upTo = (first: number, count: number) => Array.from({ length: count }, (_, n) => first + n)

async function correct(within: Within, amount: number, corrected: number) {
  const { page } = session
  await purchase(within, amount).click()
  await page.getByRole('dialog', { name: 'Primeur' }).getByRole('button', { name: 'Corriger' }).click()
  const panel = page.getByRole('dialog', { name: 'Corriger le mouvement' })
  await panel.getByRole('textbox', { name: 'Montant' }).fill(String(corrected))
  await panel.getByRole('button', { name: 'Enregistrer' }).click()
}

onTheCard('Différée', 'a validated statement reads its purchases when it is unfolded', async (page) => {
  const asked: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/api/movements')) asked.push(request.url())
  })
  const april = statementOf('25/04/26')
  assert.deepEqual(asked, [])
  await april.locator('summary').click()
  await purchase(april, 403).waitFor()
  assert.deepEqual(await amounts(april), upTo(401, 3))
  assert.equal(asked.length, 1)

  // Folded then unfolded, it has them already.
  await april.locator('summary').click()
  await april.locator('summary').click()
  assert.deepEqual(await amounts(april), upTo(401, 3))
  assert.equal(asked.length, 1)
})

onTheCard('Différée', 'purchases that did not load say so, and can be asked again', async (page) => {
  await page.route(API, (route) => route.abort())
  const april = statementOf('25/04/26')
  await april.locator('summary').click()
  await april.getByText(/ne se sont pas chargés/).waitFor()
  assert.deepEqual(await amounts(april), [])

  await page.unroute(API)
  await april.getByRole('button', { name: 'Afficher les achats' }).click()
  await purchase(april, 403).waitFor()
  assert.deepEqual(await amounts(april), upTo(401, 3))
  assert.equal(await april.getByText(/ne se sont pas chargés/).count(), 0)
})

onTheCard(
  'Différée',
  'a purchase of a validated statement reads corrected in place',
  async () => {
    const april = statementOf('25/04/26')
    await april.locator('summary').click()
    await correct(april, 402, 452)
    await purchase(april, 452).waitFor()
    assert.deepEqual(await amounts(april), [401, 452, 403])
    assert.match(await april.locator('summary').innerText(), /256,00/)
  },
  someone,
)

onTheCard(
  'Différée',
  'a statement validated while it is open keeps its purchases on screen',
  async (page) => {
    const may = statementOf('25/05/26')
    assert.deepEqual(await amounts(may), upTo(501, 3))
    const read = page.waitForResponse((response) => response.url().endsWith('/api/movements'))
    await may.getByRole('button', { name: 'Valider', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Relevé de Différée' })
    await panel.getByRole('button', { name: 'Valider', exact: true }).click()
    await may.getByText(/débité le/).waitFor()
    assert.deepEqual(await amounts(may), upTo(501, 3))
    await read
    assert.deepEqual(await amounts(may), upTo(501, 3))

    // Read again since, it follows a correction as any other.
    await correct(may, 502, 552)
    await purchase(may, 552).waitFor()
    assert.deepEqual(await amounts(may), [501, 552, 503])
  },
  someone,
)

onTheCard(
  'Immédiate',
  'an immediate card shows more of what it paid, down to its first purchase',
  async (page) => {
    assert.deepEqual(await amounts(page), upTo(101, 100))
    const more = page.getByRole('button', { name: /^Afficher plus/ })
    assert.match(await more.innerText(), /100 sur 130/)
    await more.click()
    await purchase(page, 100 + IMMEDIATE).waitFor()
    assert.deepEqual(await amounts(page), upTo(101, IMMEDIATE))
    assert.equal(await more.count(), 0)
  },
)

onTheCard('Immédiate', 'a movement that no address can name is not found', async (page) => {
  for (const id of ['x', '00000000-0000-0000-0000-000000000001'])
    assert.equal((await page.request.get(`${environment().webUrl}/api/movements/${id}`)).status(), 404, id)
})
