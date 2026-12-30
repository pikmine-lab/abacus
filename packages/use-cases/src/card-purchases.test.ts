import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What a card paid for, read on its own page: under the statement that debits
 * it on a deferred card, in one list on an immediate one, always by the day of
 * the purchase, whatever the order the purchases were declared in.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session

before(async () => {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00'), openedOn: '2026-01-01' })
  const card = { account: 'Compte courant', expiry: '2028-08' }
  await arrange.createCard({ ...card, name: 'Différée', debit: 'deferred', cutOffDay: 25, debitDay: 31 })
  await arrange.createCard({ ...card, name: 'Immédiate', debit: 'immediate' })
  const purchases = [
    ['Différée', 'Librairie', '2026-04-20', '10.00'],
    ['Différée', 'Primeur', '2026-05-02', '11.00'],
    ['Différée', 'Fleuriste', '2026-04-28', '12.00'],
    ['Différée', 'Garage', '2026-05-15', '13.00'],
    ['Différée', 'Boulangerie', '2026-06-03', '14.00'],
    ['Immédiate', 'Coiffeur', '2026-05-09', '15.00'],
    ['Immédiate', 'Cinéma', '2026-06-01', '16.00'],
    ['Immédiate', 'Opticien', '2026-03-12', '17.00'],
  ] as const
  for (const [name, payee, on, amount] of purchases)
    await arrange.declareCardPurchase({ card: name, payee, on, amount: eur(amount) })
  await arrange.validateStatement({ card: 'Différée', cutOff: '2026-04-25', debitedOn: '2026-04-30' })
  await arrange.validateStatement({ card: 'Différée', cutOff: '2026-05-25', debitedOn: '2026-05-31' })
  await preparation.close()
  session = await signedInPage(environment(), user)
})

after(async () => {
  await session?.close()
  await preparationDriver().shutdown?.()
})

/** Opens the page of a card the way a person reaches it: from the account it debits. */
async function openCard(name: string) {
  const { page } = session
  await page.goto(`${environment().webUrl}/accounts`)
  const card = page.getByRole('link').filter({ hasText: name }).first()
  if (!(await card.isVisible())) await page.locator('summary').filter({ hasText: 'Compte courant' }).click()
  await card.click()
  await page.getByRole('heading', { name }).waitFor()
  return page
}

/** Every purchase on screen, the folded ones left out. */
const shown = async () =>
  (await session.page.locator('[data-movement-row]:visible').allInnerTexts()).map((text) =>
    text
      .replace(/[\u202f\u00a0]/g, ' ')
      .split(/\s*\n+\s*/)
      .filter(Boolean)
      .join(' | '),
  )

const statementOf = (cutOff: string) =>
  session.page.locator('details').filter({ has: session.page.getByText(`Arrêté le ${cutOff}`) })

const RUNNING = ['03/06/26 | Boulangerie | −14,00 €']

test('a statement awaiting its debit is open on its purchases, a validated one shows its own once unfolded', async () => {
  await openCard('Différée')
  assert.deepEqual(await shown(), RUNNING)

  const may = statementOf('25/05/26')
  await may.locator('summary').click()
  await may.locator('[data-movement-row]').nth(2).waitFor()
  const ofMay = [
    '15/05/26 | Garage | −13,00 €',
    '02/05/26 | Primeur | −11,00 €',
    '28/04/26 | Fleuriste | −12,00 €',
  ]
  assert.deepEqual(await shown(), [...RUNNING, ...ofMay])

  await may.locator('summary').click()
  assert.deepEqual(await shown(), RUNNING)
})

test('an immediate card lists what it paid, the latest purchase first', async () => {
  await openCard('Immédiate')
  assert.deepEqual(await shown(), [
    '01/06/26 | Cinéma | −16,00 €',
    '09/05/26 | Coiffeur | −15,00 €',
    '12/03/26 | Opticien | −17,00 €',
  ])
})
