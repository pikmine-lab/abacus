import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What the commitment screens of the web add up to, and what the overview says
 * is committed a month: figures no use case reads, the MCP giving them per
 * account only.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session

before(async () => {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  const checking = { account: 'Compte courant' }
  const joint = { account: 'Compte joint' }
  await arrange.createAccount({ name: 'Compte courant', opening: eur('5000.00'), openedOn: '2026-01-01' })
  await arrange.createAccount({ name: 'Compte joint', opening: eur('5000.00'), openedOn: '2026-01-01' })
  // A week, a month, a quarter, and a month in dollars, at 0.86.
  await arrange.createSubscription({
    label: 'Box',
    payee: 'Fibre et Cie',
    ...checking,
    amount: eur('30.00'),
    firstDueOn: '2026-07-05',
  })
  await arrange.createSubscription({
    label: 'Panier',
    payee: 'La Ferme',
    ...checking,
    amount: eur('12.00'),
    firstDueOn: '2026-06-18',
    every: { unit: 'week', count: 1 },
  })
  await arrange.createSubscription({
    label: 'Assurance',
    payee: 'Abri Sûr',
    ...joint,
    amount: eur('96.00'),
    firstDueOn: '2026-07-20',
    every: { unit: 'month', count: 3 },
  })
  await arrange.createSubscription({
    label: 'Hébergement',
    payee: 'Cloud Nine',
    ...checking,
    amount: { amount: '20.00', currency: 'USD' },
    firstDueOn: '2026-06-28',
  })
  await arrange.judgeSubscription({ subscription: 'Box', judgment: 'essential' })
  await arrange.judgeSubscription({ subscription: 'Panier', judgment: 'reducible' })
  await arrange.judgeSubscription({ subscription: 'Assurance', judgment: 'to_cancel' })
  await arrange.correctCommitment({ commitment: 'Box', shares: [{ debtor: 'Alex', amount: eur('10.00') }] })
  // Cancelled: in none of the totals.
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    ...checking,
    amount: eur('25.00'),
    firstDueOn: '2026-07-15',
  })
  await arrange.endCommitment('Salle de sport', '2026-06-01')
  // One instalment of three paid, and a plan not started.
  await arrange.createFinancing({
    label: 'Canapé',
    creditor: 'Meubles Martin',
    ...checking,
    total: eur('300.00'),
    instalments: 3,
    firstDueOn: '2026-06-02',
  })
  await arrange.confirmOccurrence('Canapé')
  await arrange.createFinancing({
    label: 'Vélo',
    creditor: 'Cycles Nord',
    ...joint,
    total: eur('1200.00'),
    instalments: 6,
    firstDueOn: '2026-06-24',
  })
  await arrange.createRecurringIncome({
    label: 'Salaire',
    payer: 'Atelier Sud',
    ...checking,
    amount: eur('2000.00'),
    firstDueOn: '2026-06-25',
  })
  await arrange.createRecurringIncome({
    label: 'Allocation',
    payer: 'Caisse',
    ...checking,
    amount: eur('150.00'),
    firstDueOn: '2026-07-03',
  })
  await arrange.createRecurringIncome({
    label: 'Loyer perçu',
    payer: 'Locataire',
    ...joint,
    amount: eur('500.00'),
    firstDueOn: '2026-07-10',
  })
  await arrange.createRecurringIncome({
    label: 'Ancien loyer',
    payer: 'Ancien locataire',
    ...joint,
    amount: eur('400.00'),
    firstDueOn: '2026-07-12',
  })
  await arrange.endCommitment('Ancien loyer', '2026-05-31')
  await arrange.createInvestmentAccount({ name: 'PEA' })
  await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
  for (const [label, amount, firstDueOn] of [
    ['Versement Monde', '150.00', '2026-06-20'],
    ['Versement Europe', '80.00', '2026-07-08'],
  ] as const)
    await arrange.createInvestmentPlan({
      label,
      from: 'Compte courant',
      to: 'PEA',
      asset: 'Fonds Monde',
      amount: eur(amount),
      firstDueOn,
    })
  await preparation.close()
  session = await signedInPage(environment(), user)
  await session.page.setViewportSize({ width: 1500, height: 900 })
})

after(async () => {
  await session?.close()
  await preparationDriver().shutdown?.()
})

const plain = (text: string) =>
  text
    .replace(/[\u202f\u00a0]/g, ' ')
    .split(/\s*[\n\t]+\s*/)
    .filter(Boolean)
    .join(' | ')

/** The figures that head a screen, up to the card of what is to confirm. */
async function figuresOf(path: string): Promise<string> {
  const { page } = session
  await page.goto(`${environment().webUrl}${path}`)
  const body = plain(await page.locator('main').last().innerText())
  return body.split(' | À confirmer')[0] as string
}

/** What the header of an account or of a kind says: its name, and its total a month. */
async function headersOf(path: string): Promise<string[]> {
  const { page } = session
  await page.goto(`${environment().webUrl}${path}`)
  const said = []
  for (const region of await page.getByRole('region').all()) {
    const title = region.getByRole('heading', { level: 2 })
    if ((await title.innerText()) === 'À confirmer') continue
    for (const heading of [title, ...(await region.getByRole('heading', { level: 3 }).all())]) {
      // The nearest block around the name that also says an amount.
      const header = heading.locator('xpath=ancestor::*[contains(., "€")][1]')
      said.push(plain(await header.innerText()))
    }
  }
  return said
}

/** The header of an account of the incomes, whose total is only there when it adds lines up. */
async function incomeHeader(account: string): Promise<string> {
  const heading = session.page.getByRole('heading', { level: 2, name: account, exact: true })
  return plain(await heading.locator('xpath=..').innerText())
}

test('the recurring expenses add up what runs, by month and by year, by kind, by account', async () => {
  assert.equal(
    await figuresOf('/recurring-expenses'),
    'Coût mensuel | 431,20€/mois | soit 5 174 € par an · dont 10,00 € attendus en remboursement | ' +
      'Abonnements | 131€/mois | 4 en cours | ' +
      'Financements | 300€/mois | 1 400 € restant dû | ' +
      'Économisable | 84€/mois | 1 à résilier · 1 réductible',
  )
  // The heaviest account first; inside it, each kind with its own total.
  assert.deepEqual(await headersOf('/recurring-expenses'), [
    'Compte joint | auj. | juil. | 15 juil. | −232,00 €/mois',
    'Abonnements | −32,00 €/mois',
    'Financements | −200,00 €/mois',
    'Compte courant | auj. | juil. | 15 juil. | −199,20 €/mois',
    'Abonnements | −99,20 €/mois',
    'Financements | −100,00 €/mois',
  ])
})

test('the recurring incomes add up what comes in a month and a year, by account', async () => {
  assert.equal(
    await figuresOf('/recurring-income'),
    'Revenu mensuel | 2 650,00€/mois | 31 800 € par an · 3 sources',
  )
  assert.equal(await incomeHeader('Compte courant'), 'Compte courant | +2 150,00 €/mois')
  assert.equal(await incomeHeader('Compte joint'), 'Compte joint')
})

test('the placements say what is invested a month and a year, apart from the costs', async () => {
  const figures = await figuresOf('/investments')
  assert.equal(
    figures.slice(figures.indexOf('Épargne programmée')),
    'Épargne programmée | 230€/mois | soit 2 760 € par an',
  )
})

test('the overview says what is committed a month, placements left out', async () => {
  const { page } = session
  await page.goto(`${environment().webUrl}/`)
  const committed = page.getByText('Engagé', { exact: true }).locator('xpath=ancestor::a[1]')
  assert.equal(plain(await committed.innerText()), 'Engagé | 431,20€/mois | 4 abonnements · 2 financements')
})
