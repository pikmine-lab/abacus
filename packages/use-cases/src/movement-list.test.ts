import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What the list of movements says on the web beyond the day, the name and the
 * amount the use cases read: what each line adds under them, what the selection
 * adds up to, and the day it stops at when no period is chosen.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session

before(async () => {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  const checking = { account: 'Compte courant' }
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00'), openedOn: '2026-01-01' })
  await arrange.createAccount({ name: 'Livret A', opening: eur('0.00'), openedOn: '2026-01-01' })
  await arrange.createCard({
    name: 'Carte bleue',
    account: 'Compte courant',
    expiry: '2028-08',
    debit: 'deferred',
    cutOffDay: 25,
    debitDay: 31,
  })
  // Three people owed: one paid back, one never will, one still owes.
  const dinner = { counterparty: 'Le Zinc', on: '2026-05-04' }
  await arrange.declareSharedExpense({
    ...checking,
    amount: eur('90.00'),
    payee: 'Le Zinc',
    on: '2026-05-04',
    shares: [
      { debtor: 'Alex', amount: eur('30.00') },
      { debtor: 'Sam', amount: eur('20.00') },
      { debtor: 'Nora', amount: eur('10.00') },
    ],
  })
  await arrange.refundShare({ expense: dinner, debtor: 'Alex', amount: eur('30.00'), on: '2026-05-06' })
  await arrange.refundShare({ expense: dinner, debtor: 'Sam', amount: eur('5.00'), on: '2026-05-07' })
  await arrange.writeOffShare({ expense: dinner, debtor: 'Sam' })
  // An occurrence that draws on money received ahead for it.
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    ...checking,
    amount: eur('30.00'),
    firstDueOn: '2026-06-01',
  })
  await arrange.receiveForCommitment({
    commitment: 'Salle de sport',
    ...checking,
    payer: 'Mamie',
    amount: eur('20.00'),
    on: '2026-05-20',
  })
  await arrange.confirmOccurrence('Salle de sport')
  await arrange.declareForeignExpense({
    ...checking,
    paid: { amount: '40.00', currency: 'GBP' },
    debited: eur('47.00'),
    payee: 'The Crown',
    on: '2026-04-03',
  })
  await arrange.attachMovementToMonth({
    movement: { counterparty: 'The Crown', on: '2026-04-03' },
    month: '2026-03',
  })
  await arrange.createCategory({ name: 'Voyages' })
  await arrange.fileMovement({
    movement: { counterparty: 'The Crown', on: '2026-04-03' },
    category: 'Voyages',
  })
  await arrange.declareGhostExpense({
    ...checking,
    amount: eur('0.50'),
    payee: 'Assurance',
    on: '2026-04-02',
  })
  await arrange.declareTransfer({
    from: 'Compte courant',
    to: 'Livret A',
    amount: eur('100.00'),
    on: '2026-04-10',
  })
  // 1000 − 90 + 30 + 5 + 20 − 30 − 47 − 100 − 0.50 = 787.50, and the bank shows 8 less.
  await arrange.recordBalanceCheck({ ...checking, balance: eur('779.50'), on: '2026-06-10' })
  await arrange.settleCheckGap({ ...checking, on: '2026-06-10', actor: 'Oublis' })
  // Dated after today: one bought already, on its expected debit, the other announced.
  await arrange.declareCardPurchase({
    card: 'Carte bleue',
    amount: eur('12.00'),
    payee: 'Boulangerie',
    on: '2026-06-12',
  })
  await arrange.declareExpense({ ...checking, amount: eur('250.00'), payee: 'Hôtel', on: '2026-07-20' })
  await preparation.close()
  session = await signedInPage(environment(), user)
})

after(async () => {
  await session?.close()
  await preparationDriver().shutdown?.()
})

/** Each line as it reads on a screen of that width, its parts one after the other. */
async function linesOf(query: string, width = 1500): Promise<string[]> {
  const { page } = session
  await page.setViewportSize({ width, height: 900 })
  await page.goto(`${environment().webUrl}/movements${query}`)
  const rows = page.locator('[data-movement-row]')
  await rows.first().waitFor()
  return (await rows.allInnerTexts()).map((text) =>
    text
      .replace(/[\u202f\u00a0]/g, ' ')
      .split(/\s*[\n\t]+\s*/)
      .filter(Boolean)
      .join(' | '),
  )
}

/** The line above the list: how many movements the selection holds, and what they add up to. */
async function totalsOf(query: string): Promise<string> {
  await linesOf(query)
  const line = session.page.getByText(/^\d+ mouvements?$/).locator('xpath=..')
  return (await line.innerText()).replace(/[\u202f\u00a0]/g, ' ').replace(/\s+/g, ' ')
}

const DATED_AFTER_TODAY = [
  '20/07/26 | Hôtel | Compte courant | −250,00 €',
  '30/06/26 | achat 12/06/26 | prévu | Boulangerie | Compte courant | carte Carte bleue | −12,00 €',
]

const UP_TO_TODAY = [
  '10/06/26 | Oublis | Balance adjustment | Compte courant | −8,00 €',
  '01/06/26 | Forme et Cie | Compte courant | −30,00 € | dont 20,00 € pris sur la réserve',
  '20/05/26 | Mamie | Versé pour : Salle de sport | Compte courant | +20,00 €',
  '07/05/26 | Sam | Rembourse : Part de Sam · Le Zinc du 04/05/26 | Compte courant | +5,00 €',
  '06/05/26 | Alex | Rembourse : Part de Alex · Le Zinc du 04/05/26 | Compte courant | +30,00 €',
  '04/05/26 | Le Zinc | Compte courant | 10,00 € | Nora | −90,00 € | Alex a remboursé 30,00 € le 06/05/26 | Sam : 5,00 € sur 20,00 €, abandonné',
  '10/04/26 | Compte courant → Livret A | virement interne | 100,00 €',
  '03/04/26 | → mars 26 | The Crown | Compte courant | Voyages | −47,00 € | 40,00 £GB',
  '02/04/26 | Assurance | Compte courant | −0,50 € | fantôme',
]

test('each line says what it is owed, paid back, drew on, or was bought with, and none is dated after today', async () => {
  assert.deepEqual(await linesOf(''), UP_TO_TODAY)
})

test('a period that ends after today shows what is dated until its end', async () => {
  assert.deepEqual(await linesOf('?period=year'), [...DATED_AFTER_TODAY, ...UP_TO_TODAY])
})

test('on a phone, what has no column of its own passes under the name or the amount', async () => {
  assert.deepEqual(await linesOf('?period=month', 390), [
    'Boulangerie | 30/06/26 · Compte courant · carte Carte bleue | achat 12/06/26, prévu | −12,00 €',
    'Oublis | 10/06/26 · Compte courant | Balance adjustment | −8,00 €',
    'Forme et Cie | 01/06/26 · Compte courant | −30,00 € | dont 20,00 € pris sur la réserve',
  ])
  assert.deepEqual((await linesOf('', 390)).slice(-2), [
    'The Crown | 03/04/26 · Voyages · Compte courant | → mars 26 | −47,00 € | 40,00 £GB',
    'Assurance | 02/04/26 · Compte courant | −0,50 € | fantôme',
  ])
  assert.deepEqual(await linesOf('?advances=open', 390), [
    'Le Zinc | 04/05/26 · Compte courant | −90,00 € | Nora doit 10,00 € | Alex a remboursé 30,00 € le 06/05/26 | Sam : 5,00 € sur 20,00 €, abandonné',
  ])
})

test('the line above the list counts the selection, ghosts included, and says what it adds up to without them', async () => {
  assert.equal(await totalsOf(''), '9 mouvements dépenses 175 € revenus 55 € virements 100 €')
  assert.equal(await totalsOf('?period=year'), '11 mouvements dépenses 437 € revenus 55 € virements 100 €')
  assert.equal(await totalsOf('?type=transfer'), '1 mouvement virements 100 €')
  assert.equal(await totalsOf('?advances=refunds'), '2 mouvements revenus 35 €')
})

test('an address with a former limit, an unknown filter or an id of nothing opens the list without them', async () => {
  for (const query of [
    '?limit=300',
    '?type=gift&advances=lost&sort=mood',
    '?account=x&category=00000000-0000-0000-0000-000000000001',
  ])
    assert.deepEqual(await linesOf(query), UP_TO_TODAY)
})
