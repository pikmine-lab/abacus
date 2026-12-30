import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eur, type Money, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * How the commitment screens of the web work their figures out: one rounding a
 * commitment, amounts in another currency re-said in euros, rhythms other than
 * the month. No two lines tie, and no monthly figure lands on half a cent.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>

/** Dollars are worth 0.86 euro on the test market. */
const usd = (amount: string): Money => ({ amount, currency: 'USD' })

/** One person for the recurring expenses, one for what each rounding does, one for the rest. */
let priced: Session
let rounded: Session
let others: Session

async function person(seed: (arrange: Steps) => Promise<void>): Promise<Session> {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  await arrange.createAccount({ name: 'Compte courant', opening: eur('20000.00'), openedOn: '2026-01-01' })
  await seed(arrange)
  await preparation.close()
  const session = await signedInPage(environment(), user)
  await session.page.setViewportSize({ width: 1500, height: 900 })
  return session
}

const account = 'Compte courant'

before(async () => {
  rounded = await person(async (arrange) => {
    // A quarter of 10 is 3.333… a month, three times over: 9.99, not 10.
    for (const [label, firstDueOn] of [
      ['Revue', '2026-07-01'],
      ['Gazette', '2026-07-02'],
      ['Almanach', '2026-07-03'],
    ] as const)
      await arrange.createSubscription({
        label,
        payee: 'La Presse',
        account,
        amount: eur('10.00'),
        firstDueOn,
        every: { unit: 'month', count: 3 },
      })
    // 2 a week is 8.666… a month: the nearest cent is above.
    await arrange.createSubscription({
      label: 'Pain',
      payee: 'Le Fournil',
      account,
      amount: eur('2.00'),
      firstDueOn: '2026-07-04',
      every: { unit: 'week', count: 1 },
    })
    await arrange.createSubscription({
      label: 'Cotisation',
      payee: 'Le Cercle',
      account,
      amount: eur('120.00'),
      firstDueOn: '2026-07-05',
      every: { unit: 'year', count: 1 },
    })
  })

  priced = await person(async (arrange) => {
    // In euros: 100 dollars are 86, under 90 euros though 100 is above 90.
    for (const [label, amount, firstDueOn] of [
      ['Dollars', usd('100.00'), '2026-07-01'],
      ['Euros', eur('90.00'), '2026-07-02'],
      ['Petit', eur('10.00'), '2026-07-04'],
    ] as const)
      await arrange.createSubscription({ label, payee: 'Cloud Nine', account, amount, firstDueOn })
    // A quarter in dollars, half of it paid back: 15 dollars are 12.90 euros, 4.30 a month.
    await arrange.createSubscription({
      label: 'Partagé',
      payee: 'Cloud Nine',
      account,
      amount: usd('30.00'),
      firstDueOn: '2026-07-06',
      every: { unit: 'month', count: 3 },
    })
    await arrange.correctCommitment({
      commitment: 'Partagé',
      shares: [{ debtor: 'Alex', amount: usd('15.00') }],
    })
    // Under way: 1 200 in all with 300 left, against 600 with all of it left.
    await arrange.createFinancing({
      label: 'Entamé',
      creditor: 'Meubles Martin',
      account,
      total: eur('1200.00'),
      instalments: 4,
      firstDueOn: '2026-03-10',
    })
    for (let paid = 0; paid < 3; paid++) await arrange.confirmOccurrence('Entamé')
    await arrange.createFinancing({
      label: 'Neuf',
      creditor: 'Meubles Martin',
      account,
      total: eur('600.00'),
      instalments: 6,
      firstDueOn: '2026-07-11',
    })
    // In euros: 1 000 dollars are 860, under 900 euros.
    await arrange.createFinancing({
      label: 'Importé',
      creditor: 'Meubles Martin',
      account,
      total: usd('1000.00'),
      instalments: 4,
      firstDueOn: '2026-07-12',
    })
    await arrange.createFinancing({
      label: 'Local',
      creditor: 'Meubles Martin',
      account,
      total: eur('900.00'),
      instalments: 4,
      firstDueOn: '2026-07-13',
    })
  })

  others = await person(async (arrange) => {
    // Due today, then in a fortnight, which is as far ahead as it lists.
    await arrange.createSubscription({
      label: 'Quinzaine',
      payee: 'La Ferme',
      account,
      amount: eur('20.00'),
      firstDueOn: '2026-06-15',
      every: { unit: 'week', count: 2 },
    })
    // A month: 433.33, 200, 100.
    for (const [label, amount, firstDueOn, every] of [
      ['Cours', '100.00', '2026-07-01', { unit: 'week', count: 1 }],
      ['Salaire', '200.00', '2026-07-02', undefined],
      ['Dividende', '300.00', '2026-07-03', { unit: 'month', count: 3 }],
    ] as const)
      await arrange.createRecurringIncome({
        label,
        payer: 'Atelier Sud',
        account,
        amount: eur(amount),
        firstDueOn,
        every,
      })
    await arrange.createInvestmentAccount({ name: 'PEA' })
    await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
    // A month: 130, 100.
    for (const [label, amount, firstDueOn, every] of [
      ['Hebdo', '30.00', '2026-07-05', { unit: 'week', count: 1 }],
      ['Trimestre', '300.00', '2026-07-06', { unit: 'month', count: 3 }],
    ] as const)
      await arrange.createInvestmentPlan({
        label,
        from: account,
        to: 'PEA',
        asset: 'Fonds Monde',
        amount: eur(amount),
        firstDueOn,
        every,
      })
  })
})

after(async () => {
  for (const session of [rounded, priced, others]) await session?.close()
  await preparationDriver().shutdown?.()
})

const plain = (text: string) =>
  text
    .replace(/[\u202f\u00a0]/g, ' ')
    .split(/\s*[\n\t]+\s*/)
    .filter(Boolean)
    .join(' | ')

const open = (session: Session, path: string) => session.page.goto(`${environment().webUrl}${path}`)

/** The figures that head a screen, up to the card of what is to confirm. */
async function figuresOf(session: Session, path: string): Promise<string> {
  await open(session, path)
  const body = plain(await session.page.locator('main').last().innerText())
  return body.split(' | À confirmer')[0] as string
}

/** The names of the lines of one kind, in the order shown. */
async function linesOf(path: string, kind: 'subscription' | 'financing'): Promise<string[]> {
  await open(priced, path)
  const rows = priced.page.locator('[data-commitment]')
  await rows.first().waitFor()
  const names = []
  for (const row of await rows.all()) {
    // A financing carries the ring of what it has paid.
    const financing = (await row.innerText()).includes('reste ')
    if (financing === (kind === 'financing')) names.push(await row.locator('p').first().innerText())
  }
  return names
}

test('each commitment is rounded to the nearest cent a month before the costs are added', async () => {
  // 3 × 3.33, then 8.67 for the week and 10.00 for the year.
  assert.equal(
    (await figuresOf(rounded, '/recurring-expenses')).split(' | soit')[0],
    'Coût mensuel | 28,66€/mois',
  )
})

test('the totals re-say in euros what is expected back and what is left to pay', async () => {
  // A month: 86 + 90 + 10 + 8.60 of subscriptions, 300 + 100 + 215 + 225 of
  // instalments. Left to pay: 300 + 600 + 860 + 900.
  assert.equal(
    await figuresOf(priced, '/recurring-expenses'),
    'Coût mensuel | 1 034,60€/mois | soit 12 415 € par an · dont 4,30 € attendus en remboursement | ' +
      'Abonnements | 195€/mois | 4 en cours | ' +
      'Financements | 840€/mois | 2 660 € restant dû | ' +
      'Économisable | 0€/mois | 4 abonnements à juger',
  )
})

test('the subscriptions rank on euros, by monthly cost and by billed amount', async () => {
  for (const [query, expected] of [
    ['', ['Euros', 'Dollars', 'Petit', 'Partagé']],
    ['?subscriptions=monthly-asc', ['Partagé', 'Petit', 'Dollars', 'Euros']],
    ['?subscriptions=amount-desc', ['Euros', 'Dollars', 'Partagé', 'Petit']],
  ] as const)
    assert.deepEqual(await linesOf(`/recurring-expenses${query}`, 'subscription'), expected, query)
})

test('the financings rank on euros what is left to pay, not the total, and the instalment', async () => {
  for (const [query, expected] of [
    ['?financings=remaining-desc', ['Local', 'Importé', 'Neuf', 'Entamé']],
    ['?financings=amount-desc', ['Entamé', 'Local', 'Importé', 'Neuf']],
  ] as const)
    assert.deepEqual(await linesOf(`/recurring-expenses${query}`, 'financing'), expected, query)
})

test('a fortnightly expense is listed ahead up to a fortnight', async () => {
  await open(others, '/recurring-expenses')
  const card = others.page.getByRole('region', { name: 'À confirmer', exact: true })
  const expected = async (scope: typeof card) =>
    [...plain(await scope.innerText()).matchAll(/attendu le (\d\d\/\d\d\/\d\d)/g)].map(([, day]) => day)
  assert.deepEqual(await expected(card), ['15/06/26'])
  await card.getByRole('button', { name: /^À venir/ }).click()
  const panel = others.page.getByRole('dialog', { name: 'À venir' })
  await panel.waitFor()
  assert.deepEqual(await expected(panel), ['29/06/26'])
})

test('the incomes add up and rank by what each rhythm brings a month', async () => {
  assert.equal(
    await figuresOf(others, '/recurring-income'),
    'Revenu mensuel | 733,33€/mois | 8 800 € par an · 3 sources',
  )
  assert.deepEqual(await others.page.locator('[data-commitment] p:first-of-type').allInnerTexts(), [
    'Cours',
    'Salaire',
    'Dividende',
  ])
})

test('the placements add up and rank by what each rhythm puts aside a month', async () => {
  const figures = await figuresOf(others, '/investments')
  assert.equal(
    figures.slice(figures.indexOf('Épargne programmée')),
    'Épargne programmée | 230€/mois | soit 2 760 € par an',
  )
  await others.page.getByRole('heading', { name: 'Versements programmés' }).click()
  assert.deepEqual(await others.page.locator('[data-commitment] p:first-of-type').allInnerTexts(), [
    'Hebdo',
    'Trimestre',
  ])
})
