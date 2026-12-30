import assert from 'node:assert/strict'
import { after, before, type TestContext, test } from 'node:test'
import {
  accounts,
  commitments,
  contextFor,
  createFinancing,
  createSubscription,
  financingSchedule,
  movements,
} from '@abacus/application'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * An occurrence shown on two pages is settled once: the page that comes second
 * says that it is already settled and which one follows, and settles nothing
 * else. Whether it was left open while the other one went on, or both were sent
 * together.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
type Page = Session['page']
let session: Session
let context: Awaited<ReturnType<typeof contextFor>>
let checking: string

const named = (name: string) => ({ name, create: true })

before(async () => {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  await arrange.createAccount({ name: 'Compte courant', opening: eur('5000.00'), openedOn: '2026-01-01' })
  await preparation.close()
  context = await contextFor(user.id)
  checking = (await accounts(context, {}))[0]?.id as string
  session = await signedInPage(environment(), user)
})

after(async () => {
  await session?.close()
  await preparationDriver().shutdown?.()
})

const subscribe = async (label: string, firstDueOn: string) => {
  const { commitment } = await createSubscription(context, {
    label,
    actor: named('Fibre et Cie'),
    accountId: checking,
    amount: '30.00',
    periodUnit: 'month',
    firstDueOn,
  })
  return commitment.id
}

const finance = async (label: string, installments: { dueOn: string; amount: string }[]) => {
  const { commitment } = await createFinancing(context, {
    label,
    actor: named('Meubles Martin'),
    accountId: checking,
    installmentsTotal: installments.length,
    installments,
    firstDueOn: installments[0]?.dueOn as string,
  })
  return commitment.id
}

/** What was paid for a commitment, oldest first. */
const paid = async (commitmentId: string) =>
  (await movements(context, { commitmentId, sort: { field: 'date', direction: 'asc' } })).movements.map(
    ({ happenedOn, amount }) => `${happenedOn} ${amount.amount}`,
  )

const nextDueOn = async (id: string) =>
  (await commitments(context, {})).commitments.find((commitment) => commitment.id === id)?.nextDueOn

/** The recurring expenses in a tab of their own, closed with the test. */
async function openTab(t: TestContext): Promise<Page> {
  const page = await session.page.context().newPage()
  t.after(() => page.close())
  await page.goto(`${environment().webUrl}/recurring-expenses`)
  return page
}

const toConfirm = (page: Page) => page.getByRole('region', { name: 'À confirmer', exact: true })
const forms = (page: Page, commitmentId: string) =>
  toConfirm(page)
    .locator('form')
    .filter({ has: page.locator(`[name="commitmentId"][value="${commitmentId}"]`) })

const confirm = (page: Page, commitmentId: string) =>
  forms(page, commitmentId).getByRole('button', { name: 'Confirmer', exact: true }).click()

async function skip(page: Page, label: string) {
  await toConfirm(page)
    .getByRole('button', { name: `Actions sur ${label}`, exact: true })
    .click()
  await page.getByRole('menuitem', { name: 'Passer cette échéance' }).getByRole('button').click()
}

/** What the page says once its gesture was refused; nothing when it went through. */
async function answer(page: Page): Promise<string | null> {
  await page.waitForLoadState('networkidle')
  return new URL(page.url()).searchParams.get('error')
}

/** Holds what each page posts until all of them have, then lets every post through at once. */
async function together(pages: Page[]) {
  let waiting = pages.length
  let release: () => void
  const all = new Promise<void>((resolve) => {
    release = resolve
  })
  for (const page of pages)
    await page.route('**/recurring-expenses*', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      if (--waiting === 0) release()
      await all
      await route.continue()
    })
  return pages.map((page) => page.waitForResponse((response) => response.request().method() === 'POST'))
}

test('a page left open settles no other occurrence than the one it shows', async (t) => {
  const id = await subscribe('Box', '2026-04-05')
  const [first, leftOpen] = [await openTab(t), await openTab(t)]
  await confirm(first, id)
  assert.equal(await answer(first), null)

  await confirm(leftOpen, id)
  await leftOpen.waitForURL(/[?&]error=/)
  assert.equal(await answer(leftOpen), 'Cette échéance est déjà réglée. La prochaine est celle du 05/05/26.')
  assert.deepEqual(await paid(id), ['2026-04-05 30.00'])
  assert.equal(await nextDueOn(id), '2026-05-05')

  // Refreshed by its own refusal, the page shows the one that follows.
  await confirm(leftOpen, id)
  await toConfirm(leftOpen).getByText('attendu le 05/05/26').waitFor({ state: 'detached' })
  assert.deepEqual(await paid(id), ['2026-04-05 30.00', '2026-05-05 30.00'])
})

test('a page left open passes over no other occurrence than the one it shows', async (t) => {
  const id = await subscribe('Salle de sport', '2026-04-05')
  const [first, leftOpen] = [await openTab(t), await openTab(t)]
  await skip(first, 'Salle de sport')
  assert.equal(await answer(first), null)

  await skip(leftOpen, 'Salle de sport')
  await leftOpen.waitForURL(/[?&]error=/)
  assert.equal(await answer(leftOpen), 'Cette échéance est déjà réglée. La prochaine est celle du 05/05/26.')
  assert.equal(await nextDueOn(id), '2026-05-05')
  assert.deepEqual(await paid(id), [])
})

test('of two pages confirming the same occurrence at once, one settles it and the other says so', async (t) => {
  const id = await subscribe('Électricité', '2026-04-05')
  const pages = [await openTab(t), await openTab(t)]
  const sent = await together(pages)
  await Promise.all(pages.map((page) => confirm(page, id)))
  await Promise.all(sent)

  const answers = await Promise.all(pages.map(answer))
  assert.deepEqual(answers.filter(Boolean), [
    'Cette échéance est déjà réglée. La prochaine est celle du 05/05/26.',
  ])
  assert.deepEqual(await paid(id), ['2026-04-05 30.00'])
  assert.equal(await nextDueOn(id), '2026-05-05')
})

test('of a confirmation and a skip sent at once, one settles the occurrence', async (t) => {
  const id = await subscribe('Presse', '2026-04-05')
  const pages = [await openTab(t), await openTab(t)]
  const sent = await together(pages)
  await Promise.all([confirm(pages[0] as Page, id), skip(pages[1] as Page, 'Presse')])
  await Promise.all(sent)

  const answers = await Promise.all(pages.map(answer))
  assert.equal(answers.filter(Boolean).length, 1)
  assert.equal(await nextDueOn(id), '2026-05-05')
  // Paid when the confirmation came first, not when it was refused.
  assert.deepEqual(await paid(id), answers[0] ? [] : ['2026-04-05 30.00'])
})

test('of two installments due the same day, the first is confirmed, then the second', async (t) => {
  const id = await finance('Cuisine', [
    { dueOn: '2026-06-01', amount: '100.00' },
    { dueOn: '2026-06-01', amount: '250.00' },
    { dueOn: '2026-07-01', amount: '150.00' },
  ])
  const [page, leftOpen] = [await openTab(t), await openTab(t)]
  const offered = (at: Page) => forms(at, id).getByRole('textbox', { name: 'Montant réellement prélevé' })
  // One line carries the gesture, the other one says which day it waits for.
  assert.deepEqual(await offered(page).evaluateAll((fields) => fields.map((field) => field.value)), [
    '100,00',
  ])
  await toConfirm(page).getByText('prélèvement de 250,00 € sur Compte courant').waitFor()
  assert.equal(await toConfirm(page).getByText('après l’échéance du 01/06/26').count(), 1)

  await confirm(page, id)
  await offered(page).and(page.locator('[value="250,00"]')).waitFor()
  assert.deepEqual(await paid(id), ['2026-06-01 100.00'])

  // The day is still the one of the next line: its own id tells the settled one.
  await confirm(leftOpen, id)
  await leftOpen.waitForURL(/[?&]error=/)
  assert.equal(await answer(leftOpen), 'Cette échéance est déjà réglée. La prochaine est celle du 01/06/26.')
  assert.deepEqual(await paid(id), ['2026-06-01 100.00'])

  await confirm(page, id)
  await offered(page).waitFor({ state: 'detached' })
  const { installments } = await financingSchedule(context, { id })
  assert.deepEqual(
    installments.map(({ amount, movementId }) => [amount.amount, movementId !== null]),
    [
      ['100.00', true],
      ['250.00', true],
      ['150.00', false],
    ],
  )
})
