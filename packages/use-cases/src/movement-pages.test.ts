import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, test } from 'node:test'
import type { CaseUser, Steps } from '@abacus/use-case-language'
import { eur } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * The list of movements grows a page at a time, in place. Whatever happens
 * while a page loads (a second click, another filter, a network that fails, a
 * correction, a step back), no line comes twice, none belongs to a selection
 * left behind, and what failed can be asked again.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session
/** Whom the tests that only read share. */
let reader: CaseUser

/** Whose payee takes a very long name. */
let longNamed: string

const API = '**/api/movements'
const COUNT = 250

/** The day of the nth movement, the latest first: two a day, back from the day of the suite. */
const dayOf = (n: number) => new Date(Date.UTC(2026, 5, 15 - Math.floor(n / 2))).toISOString().slice(0, 10)

/** Someone with a ledger of their own, which a test can change without another seeing it. */
async function someone(): Promise<CaseUser> {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  const account = 'Compte courant'
  await arrange.createAccount({ name: account, opening: eur('0.00'), openedOn: '2026-01-01' })
  // Each worth its own amount, 1001 for the latest: a line is told by it. One in ten is an income.
  for (let n = COUNT - 1; n >= 0; n--) {
    const [on, amount] = [dayOf(n), eur(`${1001 + n}.00`)]
    if (n === 150)
      await arrange.declareSharedExpense({
        account,
        amount,
        payee: 'Traiteur',
        on,
        shares: [{ debtor: 'Alex', amount: eur('20.00') }],
      })
    else if (n % 10 === 5) await arrange.declareIncome({ account, amount, payer: 'ACME', on })
    else await arrange.declareExpense({ account, amount, payee: 'Primeur', on })
  }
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
 * A browser of its own for each test, so that a route one holds back never
 * reaches the next. The tests run in any order: one that writes does it as
 * `someone` else.
 */
function onThePage(
  name: string,
  body: (page: Session['page']) => Promise<void>,
  who: () => CaseUser | Promise<CaseUser> = () => reader,
) {
  test(name, async () => {
    session = await signedInPage(environment(), await who())
    try {
      await session.page.setViewportSize({ width: 1500, height: 900 })
      await body(session.page)
    } finally {
      await session.close()
    }
  })
}

const open = async (query = '') => {
  await session.page.goto(`${environment().webUrl}/movements${query}`)
  await rows().first().waitFor()
}
const rows = () => session.page.locator('[data-movement-row]')
const more = () => session.page.getByRole('button', { name: /^Afficher plus/ })

/** The amounts on screen, one per line, which tell the movements apart. */
const amounts = async () =>
  (
    await rows()
      .getByRole('button', { name: /^Ouvrir / })
      .evaluateAll((lines) => lines.map((line) => line.getAttribute('aria-label') ?? ''))
  ).map((label) =>
    Number(
      label
        .split(' · ')
        .at(-1)
        ?.replace(/[^\d,]/g, '')
        .replace(',', '.'),
    ),
  )

const upTo = (count: number) => Array.from({ length: count }, (_, n) => 1001 + n)

const shows = (count: number) =>
  session.page.waitForFunction(`document.querySelectorAll('[data-movement-row]').length === ${count}`)

/** Holds back the pages asked for until `release`, and counts them. */
async function heldBack() {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const asked: { url: string; method: string }[] = []
  await session.page.route(API, async (route) => {
    asked.push({ url: route.request().url(), method: route.request().method() })
    await released
    await route.continue().catch(() => {})
  })
  return { asked, release }
}

onThePage('the next lines come under those already read, without leaving the page', async (page) => {
  await open()
  assert.deepEqual(await amounts(), upTo(100))
  await more().scrollIntoViewIfNeeded()
  const before = { url: page.url(), scroll: await page.evaluate('window.scrollY') }
  assert.match(await more().innerText(), /100 sur 250/)

  await more().click()
  await shows(200)
  assert.deepEqual(await amounts(), upTo(200))
  assert.deepEqual({ url: page.url(), scroll: await page.evaluate('window.scrollY') }, before)
  assert.match(await more().innerText(), /200 sur 250/)

  await more().click()
  await shows(250)
  assert.deepEqual(await amounts(), upTo(250))
  assert.equal(await more().count(), 0)
})

onThePage('a former link that carries a limit opens on the first page', async () => {
  await open('?limit=300')
  assert.deepEqual(await amounts(), upTo(100))
})

onThePage('while it loads it says so, and a second click asks for nothing more', async (page) => {
  await open()
  const { asked, release } = await heldBack()
  await more().evaluate((button) => {
    button.click()
    button.click()
  })
  const loading = page.getByRole('button', { name: 'Chargement…' })
  // Said to be disabled, and pressed all the same.
  await loading.click({ force: true })
  release()
  await shows(200)
  assert.deepEqual(await amounts(), upTo(200))
  assert.deepEqual(asked, [{ url: `${environment().webUrl}/api/movements`, method: 'POST' }])
})

onThePage('a filter chosen while a page loads leaves no line of the former selection', async (page) => {
  await open()
  const { release } = await heldBack()
  await more().click()
  await page.getByRole('button', { name: 'Chargement…' }).waitFor()
  await page.getByRole('tab', { name: 'Revenus' }).click()
  await shows(25)
  release()
  await page.waitForLoadState('networkidle')
  assert.deepEqual(await amounts(), upTo(COUNT).filter(isIncome))
})

/** Whether the nth movement, by its amount, is an income. */
const isIncome = (amount: number) => amount % 10 === 6

onThePage('the next lines of a filtered list keep to its filter', async () => {
  const expenses = upTo(COUNT).filter((amount) => !isIncome(amount))
  await open('?type=expense')
  assert.deepEqual(await amounts(), expenses.slice(0, 100))
  await more().click()
  await shows(200)
  assert.deepEqual(await amounts(), expenses.slice(0, 200))
})

onThePage(
  'sorting from the keyboard keeps the focus on the column, which a second press reverses',
  async (page) => {
    const sorted = (way: string) => page.getByRole('button', { name: `Montant, tri ${way}` })
    const biggest = upTo(COUNT).reverse()
    await open()
    await more().click()
    await shows(200)

    await page.getByRole('button', { name: 'Trier par Montant' }).focus()
    await page.keyboard.press('Enter')
    await sorted('décroissant').waitFor()
    // Another order is another list: it starts again from its first page.
    await shows(100)
    assert.deepEqual(await amounts(), biggest.slice(0, 100))
    assert.match(await more().innerText(), /100 sur 250/)

    // Pressed where the focus is, not where the button would be found.
    await page.keyboard.press('Enter')
    await sorted('croissant').waitFor()
    await page.waitForFunction("document.activeElement?.getAttribute('aria-label')?.startsWith('Montant')")
    assert.deepEqual(await amounts(), upTo(100))

    await more().click()
    await shows(200)
    assert.deepEqual(await amounts(), upTo(200))
  },
)

onThePage(
  'another order chosen while a page loads, or after one failed, starts from nothing',
  async (page) => {
    await open()
    await page.route(API, (route) => route.abort())
    await more().click()
    await page.getByText(/ne s’est pas chargée/).waitFor()
    await page.getByRole('button', { name: 'Trier par Montant' }).click()
    await page.getByRole('button', { name: 'Montant, tri décroissant' }).waitFor()
    await page.getByText(/ne s’est pas chargée/).waitFor({ state: 'detached' })
    await page.unroute(API)

    const { release } = await heldBack()
    await more().click()
    await page.getByRole('button', { name: 'Chargement…' }).waitFor()
    await page.getByRole('button', { name: 'Montant, tri décroissant' }).click()
    await page.getByRole('button', { name: 'Montant, tri croissant' }).waitFor()
    await more().waitFor()
    release()
    await page.waitForLoadState('networkidle')
    assert.deepEqual(await amounts(), upTo(100))
  },
)

onThePage(
  'the list sorted on names goes on after one longer than a name can be today',
  async (page) => {
    // Written as it was before the names had a length: no gesture takes one so long any more.
    const postgres = createRequire(new URL('../../platform/package.json', import.meta.url))('postgres')
    const sql = postgres(process.env.DATABASE_URL, { onnotice: () => {} })
    try {
      const long = 'é'.repeat(400)
      const renamed = await sql`
        update ledger.actor set name = ${long} where user_id = ${longNamed} and name = 'Primeur'
      `
      assert.equal(renamed.count, 1)
    } finally {
      await sql.end()
    }
    await open('?sort=counterparty-asc')
    await more().click()
    await shows(200)
    assert.equal(new Set(await amounts()).size, 200)
    assert.equal(await page.getByText(/ne s’est pas chargée/).count(), 0)
  },
  async () => {
    const user = await someone()
    longNamed = user.id
    return user
  },
)

onThePage('a page that did not load says so, and can be asked again', async (page) => {
  await open()
  await page.route(API, (route) => route.abort())
  await more().click()
  await page.getByText(/ne s’est pas chargée/).waitFor()
  assert.deepEqual(await amounts(), upTo(100))

  await page.unroute(API)
  await more().click()
  await shows(200)
  assert.deepEqual(await amounts(), upTo(200))
  assert.equal(await page.getByText(/ne s’est pas chargée/).count(), 0)
})

onThePage('going back finds each selection without a line twice', async (page) => {
  await open()
  await more().click()
  await shows(200)
  await page.getByRole('tab', { name: 'Revenus' }).click()
  await shows(25)
  await page.goBack()
  await page.waitForFunction("document.querySelectorAll('[data-movement-row]').length >= 100")
  const found = await amounts()
  assert.deepEqual(found, upTo(found.length))
  await more().click()
  await shows(found.length + (found.length === 200 ? 50 : 100))
  assert.deepEqual(await amounts(), upTo(found.length === 200 ? 250 : 200))
})

onThePage('what is owed takes its column when a line that comes later is owed on', async (page) => {
  await open()
  const column = page.getByRole('columnheader', { name: 'À rembourser' })
  assert.equal(await column.count(), 0)
  await more().click()
  await shows(200)
  assert.equal(await column.count(), 1)
})

onThePage(
  'the route answers a signed-in person only, refuses what is not a selection, and is not kept',
  async (page) => {
    await open()
    const url = `${environment().webUrl}/api/movements`
    const ask = (data: unknown) => page.request.post(url, { data })
    const answer = await ask({ kind: 'income', limit: 5 })
    assert.equal(answer.status(), 200)
    assert.equal((await answer.json()).rows.length, 5)
    assert.match(answer.headers()['cache-control'] ?? '', /no-store/)

    for (const refused of [
      'not json',
      null,
      [],
      { accountId: 'x' },
      { from: '2026-02-31' },
      { limit: 5000 },
      { after: 'no-such-place' },
      { search: 'a'.repeat(1001) },
    ])
      assert.equal((await ask(refused)).status(), 400, JSON.stringify(refused)?.slice(0, 80))
    assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 401)
  },
)

onThePage('a text too long to search is cut, not refused', async (page) => {
  await page.goto(`${environment().webUrl}/movements?q=${'primeur%20'.repeat(150)}`)
  await rows().first().waitFor()
  assert.equal((await amounts()).length, 100)
})

const line = (amount: number) =>
  rows().filter({
    has: session.page.getByRole('button', {
      name: new RegExp(`· ${String(amount).replace(/^1/, '1\\s')},00`),
    }),
  })

/** Opens the correction of a line, from the panel that reads it. */
async function correcting(amount: number) {
  const { page } = session
  await line(amount).click()
  await page.getByRole('dialog', { name: 'Primeur' }).getByRole('button', { name: 'Corriger' }).click()
  const panel = page.getByRole('dialog', { name: 'Corriger le mouvement' })
  return {
    async amountTo(text: string) {
      await panel.getByRole('textbox', { name: 'Montant' }).fill(text)
      await panel.getByRole('button', { name: 'Enregistrer' }).click()
    },
    async remove() {
      await panel.getByRole('button', { name: 'Supprimer', exact: true }).click()
      const confirm = page.getByRole('alertdialog', { name: 'Supprimer ce mouvement ?' })
      await confirm.getByRole('button', { name: 'Supprimer', exact: true }).click()
    },
  }
}

onThePage(
  'correcting then deleting a line of the second page keeps as many lines, up to date',
  async () => {
    await open()
    await more().click()
    await shows(200)

    await (await correcting(1171)).amountTo('1900')
    await line(1900).waitFor()
    await line(1171).waitFor({ state: 'detached' })
    assert.deepEqual(
      await amounts(),
      upTo(200).map((amount) => (amount === 1171 ? 1900 : amount)),
    )

    await (await correcting(1900)).remove()
    await line(1900).waitFor({ state: 'detached' })
    await line(1201).waitFor()
    assert.deepEqual(
      await amounts(),
      upTo(201).filter((amount) => amount !== 1171),
    )
    assert.match(await more().innerText(), /200 sur 249/)
  },
  someone,
)

onThePage(
  'a correction whose lines cannot be read again leaves no former figure on screen',
  async (page) => {
    await open()
    await more().click()
    await shows(200)
    await page.route(API, (route) => route.abort())
    await (await correcting(1180)).amountTo('1800')
    await page.getByText(/ne s’est pas chargée/).waitFor()
    assert.deepEqual(await amounts(), upTo(100))

    await page.unroute(API)
    await more().click()
    await shows(200)
    assert.equal(await line(1800).count(), 1)
    assert.equal(await line(1180).count(), 0)
  },
  someone,
)
