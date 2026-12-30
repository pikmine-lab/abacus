import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { type CaseUser, eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * A session that ended while a list was open: asking for more of it leads to
 * the sign-in page, as opening any page does, since asking again would never
 * bring anything.
 */

type Page = Awaited<ReturnType<typeof signedInPage>>['page']
let user: CaseUser

const ACCOUNT = 'Compte courant'
/** One more than a list opens on. */
const COUNT = 101
const DAYS = Array.from({ length: COUNT }, (_, n) =>
  new Date(Date.UTC(2026, 2, 1 + n)).toISOString().slice(0, 10),
)

before(async () => {
  user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  await arrange.createAccount({ name: ACCOUNT, opening: eur('0.00'), openedOn: '2026-01-01' })
  const card = { account: ACCOUNT, expiry: '2028-08' }
  await arrange.createCard({ ...card, name: 'Différée', debit: 'deferred', cutOffDay: 25, debitDay: 31 })
  await arrange.createCard({ ...card, name: 'Immédiate', debit: 'immediate' })
  const buy = (name: string, on: string) =>
    arrange.declareCardPurchase({ card: name, payee: 'Primeur', on, amount: eur('1.00') })
  await buy('Différée', '2026-01-20')
  await arrange.validateStatement({ card: 'Différée', cutOff: '2026-01-25', debitedOn: '2026-01-31' })
  for (const on of DAYS) {
    await buy('Immédiate', on)
    await arrange.recordBalanceCheck({ account: ACCOUNT, balance: eur('0.00'), on })
  }
  await preparation.close()
})

after(async () => {
  await preparationDriver().shutdown?.()
})

function leadsToSignIn(name: string, ask: (page: Page, endSession: () => Promise<void>) => Promise<void>) {
  test(name, async () => {
    const session = await signedInPage(environment(), user)
    const { page } = session
    try {
      await ask(page, () => page.context().clearCookies())
      await page.waitForURL(`${environment().webUrl}/login`)
      assert.equal(await page.getByText(/Réessaie/).count(), 0)
    } finally {
      await session.close()
    }
  })
}

const more = (page: Page) => page.getByRole('button', { name: /^Afficher plus/ })

async function openAccounts(page: Page) {
  await page.goto(`${environment().webUrl}/accounts`)
  await page.getByRole('button', { name: `Actions sur ${ACCOUNT}`, exact: true }).waitFor()
}

async function openCard(page: Page, name: string) {
  await openAccounts(page)
  const card = page.getByRole('link').filter({ hasText: name }).first()
  if (!(await card.isVisible())) await page.locator('summary').filter({ hasText: ACCOUNT }).click()
  await card.click()
  await page.getByRole('heading', { name }).waitFor()
}

leadsToSignIn('more movements', async (page, endSession) => {
  await page.goto(`${environment().webUrl}/movements`)
  await more(page).waitFor()
  await endSession()
  await more(page).click()
})

leadsToSignIn('more purchases of an immediate card', async (page, endSession) => {
  await openCard(page, 'Immédiate')
  await more(page).waitFor()
  await endSession()
  await more(page).click()
})

leadsToSignIn('the purchases of a validated statement', async (page, endSession) => {
  await openCard(page, 'Différée')
  await endSession()
  await page.locator('details summary').click()
})

leadsToSignIn('older balance checks', async (page, endSession) => {
  await openAccounts(page)
  await page.getByRole('button', { name: `Actions sur ${ACCOUNT}`, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Pointages' }).click()
  await more(page).waitFor()
  await endSession()
  await more(page).click()
})
