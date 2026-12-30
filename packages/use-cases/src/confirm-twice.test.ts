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
  reviseSchedule,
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
 * together. And a page left open while a plan is revised follows the revision.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
type Page = Session['page']
type Locator = ReturnType<Page['locator']>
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

/** The lines to confirm of a commitment, told by its name: one that waits for another has no form. */
const linesNamed = (page: Page, label: string) =>
  toConfirm(page).getByText(label, { exact: true }).locator('xpath=../..')

/** A gesture a page has sent, and the line of the occurrence it is about. */
interface Sent {
  page: Page
  line: Locator
}

/**
 * The line a page offers to settle for a commitment, told by its occurrence: the
 * one that follows is another. Told by its fields alone: an open menu hides the
 * rest of the page from whoever looks for a role.
 */
async function lineShown(page: Page, commitmentId: string): Promise<Locator> {
  let line = page.locator('form').filter({ has: page.locator('[name="amount"]') })
  for (const name of ['commitmentId', 'dueOn', 'installmentId']) {
    const value = await forms(page, commitmentId).locator(`[name="${name}"]`).inputValue()
    line = line.filter({ has: page.locator(`[name="${name}"][value="${value}"]`) })
  }
  return line
}

async function confirm(page: Page, commitmentId: string): Promise<Sent> {
  const line = await lineShown(page, commitmentId)
  await line.getByRole('button', { name: 'Confirmer', exact: true }).click()
  return { page, line }
}

async function skip(page: Page, commitmentId: string, label: string): Promise<Sent> {
  const line = await lineShown(page, commitmentId)
  await toConfirm(page)
    .getByRole('button', { name: `Actions sur ${label}`, exact: true })
    .click()
  await page.getByRole('menuitem', { name: 'Passer cette échéance' }).getByRole('button').click()
  return { page, line }
}

/** Why the last gesture was refused, as the page says it. Told by its markup: an open menu hides it from roles. */
const refusal = (page: Page) => page.locator('main [role="alert"]')

/**
 * What the page says once its gesture is over; nothing when it went through.
 * The occurrence is settled either way, by this page or by the other one, so
 * the answer always takes its line away, in the render that says why.
 */
async function answer({ page, line }: Sent): Promise<string | null> {
  await line.waitFor({ state: 'detached' })
  return (await refusal(page).count()) ? refusal(page).innerText() : null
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
}

test('a page left open settles no other occurrence than the one it shows', async (t) => {
  const id = await subscribe('Box', '2026-04-05')
  const [first, leftOpen] = [await openTab(t), await openTab(t)]
  assert.equal(await answer(await confirm(first, id)), null)

  const refused = await answer(await confirm(leftOpen, id))
  assert.equal(refused, 'Cette échéance est déjà réglée. La prochaine est celle du 05/05/26.')
  assert.deepEqual(await paid(id), ['2026-04-05 30.00'])
  assert.equal(await nextDueOn(id), '2026-05-05')

  // Refreshed by its own refusal, the page shows the one that follows. Once that
  // one went through, nothing of the refusal is left, for a reload to say again.
  assert.equal(await answer(await confirm(leftOpen, id)), null)
  await leftOpen.reload()
  assert.equal(await forms(leftOpen, id).locator('[name="dueOn"]').inputValue(), '2026-06-05')
  assert.equal(await refusal(leftOpen).count(), 0)
  assert.deepEqual(await paid(id), ['2026-04-05 30.00', '2026-05-05 30.00'])
})

test('a page left open passes over no other occurrence than the one it shows', async (t) => {
  const id = await subscribe('Salle de sport', '2026-04-05')
  const [first, leftOpen] = [await openTab(t), await openTab(t)]
  assert.equal(await answer(await skip(first, id, 'Salle de sport')), null)

  const refused = await answer(await skip(leftOpen, id, 'Salle de sport'))
  assert.equal(refused, 'Cette échéance est déjà réglée. La prochaine est celle du 05/05/26.')
  assert.equal(await nextDueOn(id), '2026-05-05')
  assert.deepEqual(await paid(id), [])
})

test('of two pages confirming the same occurrence at once, one settles it and the other says so', async (t) => {
  const id = await subscribe('Électricité', '2026-04-05')
  const pages = [await openTab(t), await openTab(t)]
  await together(pages)
  const sent = await Promise.all(pages.map((page) => confirm(page, id)))

  const answers = await Promise.all(sent.map(answer))
  assert.deepEqual(answers.filter(Boolean), [
    'Cette échéance est déjà réglée. La prochaine est celle du 05/05/26.',
  ])
  assert.deepEqual(await paid(id), ['2026-04-05 30.00'])
  assert.equal(await nextDueOn(id), '2026-05-05')
})

test('of a confirmation and a skip sent at once, one settles the occurrence', async (t) => {
  const id = await subscribe('Presse', '2026-04-05')
  const pages = [await openTab(t), await openTab(t)]
  await together(pages)
  const sent = await Promise.all([confirm(pages[0] as Page, id), skip(pages[1] as Page, id, 'Presse')])

  const answers = await Promise.all(sent.map(answer))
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
  const waiting = linesNamed(page, 'Cuisine').filter({ hasText: 'après l’échéance du 01/06/26' })
  await waiting.getByText('prélèvement de 250,00 € sur Compte courant').waitFor()

  await confirm(page, id)
  await offered(page).and(page.locator('[value="250,00"]')).waitFor()
  assert.deepEqual(await paid(id), ['2026-06-01 100.00'])

  // The day is still the one of the next line: its own id tells the settled one.
  const refused = await answer(await confirm(leftOpen, id))
  assert.equal(refused, 'Cette échéance est déjà réglée. La prochaine est celle du 01/06/26.')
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

test('the line of an installment revised meanwhile takes its new day and amount, the others keep what was typed', async (t) => {
  const revised = await finance('Canapé', [
    { dueOn: '2026-06-02', amount: '555.55' },
    { dueOn: '2026-08-02', amount: '100.00' },
  ])
  const dearer = await finance('Vélo', [
    { dueOn: '2026-06-03', amount: '80.00' },
    { dueOn: '2026-08-03', amount: '80.00' },
  ])
  const untouched = await subscribe('Téléphone', '2026-06-04')
  const other = await subscribe('Journal', '2026-06-05')
  const page = await openTab(t)
  const amount = (id: string) => forms(page, id).getByRole('textbox', { name: 'Montant réellement prélevé' })
  await amount(untouched).fill('31,50')

  const revise = async (id: string, dueOn: string, amount: string) => {
    const [first, second] = (await financingSchedule(context, { id })).installments.map((line) => ({
      id: line.id,
      dueOn: line.dueOn,
      amount: line.amount.amount,
    }))
    await reviseSchedule(context, { id, installments: [{ ...first!, dueOn, amount }, second!] })
  }
  await revise(revised, '2026-06-06', '666.66')
  await revise(dearer, '2026-06-03', '95.00')
  // Any gesture of the page refreshes it.
  assert.equal(await answer(await confirm(page, other)), null)

  assert.equal(await amount(revised).inputValue(), '666,66')
  assert.equal(await amount(dearer).inputValue(), '95,00')
  assert.equal(await amount(untouched).inputValue(), '31,50')
  assert.equal(await answer(await confirm(page, revised)), null)
  assert.deepEqual(await paid(revised), ['2026-06-06 666.66'])
})

test('an installment taken out of its plan meanwhile is said to be gone, in the words of the list', async (t) => {
  const id = await finance('Matelas', [
    { dueOn: '2026-06-07', amount: '40.00' },
    { dueOn: '2026-08-07', amount: '60.00' },
  ])
  const page = await openTab(t)
  const [, kept] = (await financingSchedule(context, { id })).installments
  await reviseSchedule(context, {
    id,
    installments: [{ id: kept!.id, dueOn: kept!.dueOn, amount: kept!.amount.amount }],
  })

  assert.equal(
    await answer(await confirm(page, id)),
    'Cette échéance n’existe plus : son plan a été révisé. La liste est à jour.',
  )
  assert.deepEqual(await paid(id), [])
})
