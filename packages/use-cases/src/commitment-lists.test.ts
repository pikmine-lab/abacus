import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * How the commitment screens of the web list what runs, what is over and what
 * waits: the groups, every order each list offers, and the dates of the ends.
 * Every date and every cost differs, so no order rests on a tie.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session
type Locator = ReturnType<Session['page']['getByRole']>

before(async () => {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  const checking = { account: 'Compte courant' }
  const joint = { account: 'Compte joint' }
  await arrange.createAccount({ name: 'Compte courant', opening: eur('5000.00'), openedOn: '2026-01-01' })
  await arrange.createAccount({ name: 'Compte joint', opening: eur('5000.00'), openedOn: '2026-01-01' })
  await arrange.createCard({
    name: 'Carte bleue',
    account: 'Compte courant',
    expiry: '2028-08',
    debit: 'immediate',
  })
  for (const [label, payee, account, amount, firstDueOn, every, card] of [
    ['Box', 'Fibre et Cie', checking, '30.00', '2026-06-05', undefined, undefined],
    ['Panier', 'La Ferme', checking, '12.00', '2026-06-18', { unit: 'week', count: 1 }, undefined],
    ['Assurance', 'Abri Sûr', checking, '96.00', '2026-07-20', { unit: 'month', count: 3 }, undefined],
    ['Cinéma', 'Grand Écran', checking, '10.00', '2026-06-28', undefined, 'Carte bleue'],
    ['Parking', 'Parc Auto', joint, '70.00', '2026-07-01', undefined, undefined],
  ] as const)
    await arrange.createSubscription({
      label,
      payee,
      ...account,
      amount: eur(amount),
      firstDueOn,
      every,
      card,
    })
  for (const [label, account, total, instalments, firstDueOn] of [
    ['Canapé', checking, '300.00', 3, '2026-06-02'],
    ['Matelas', checking, '600.00', 12, '2026-06-12'],
    ['Lave-linge', checking, '240.00', 2, '2026-06-22'],
    ['Vélo', joint, '2100.00', 6, '2026-06-24'],
  ] as const)
    await arrange.createFinancing({
      label,
      creditor: 'Meubles Martin',
      ...account,
      total: eur(total),
      instalments,
      firstDueOn,
    })
  for (const [label, account, amount, firstDueOn] of [
    ['Salaire', checking, '2000.00', '2026-06-25'],
    ['Allocation', checking, '150.00', '2026-06-03'],
    ['Bourse', checking, '300.00', '2026-07-02'],
    ['Loyer perçu', joint, '500.00', '2026-06-10'],
  ] as const)
    await arrange.createRecurringIncome({
      label,
      payer: 'Atelier Sud',
      ...account,
      amount: eur(amount),
      firstDueOn,
    })
  await arrange.createInvestmentAccount({ name: 'PEA' })
  await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
  for (const [label, amount, firstDueOn] of [
    ['Versement Monde', '150.00', '2026-06-20'],
    ['Versement Europe', '80.00', '2026-06-08'],
    ['Versement Obligations', '40.00', '2026-06-12'],
  ] as const)
    await arrange.createInvestmentPlan({
      label,
      from: 'Compte courant',
      to: 'PEA',
      asset: 'Fonds Monde',
      amount: eur(amount),
      firstDueOn,
    })
  // Over: a subscription cancelled, a plan paid off, an income stopped.
  await arrange.createSubscription({
    label: 'Salle de sport',
    payee: 'Forme et Cie',
    ...checking,
    amount: eur('25.00'),
    firstDueOn: '2026-05-15',
  })
  await arrange.endCommitment('Salle de sport', '2026-06-01')
  await arrange.createFinancing({
    label: 'Téléphone',
    creditor: 'Meubles Martin',
    ...checking,
    total: eur('100.00'),
    instalments: 2,
    firstDueOn: '2026-04-03',
  })
  await arrange.confirmOccurrence('Téléphone')
  await arrange.confirmOccurrence('Téléphone')
  await arrange.createRecurringIncome({
    label: 'Ancien loyer',
    payer: 'Ancien locataire',
    ...joint,
    amount: eur('400.00'),
    firstDueOn: '2026-07-12',
  })
  await arrange.endCommitment('Ancien loyer', '2026-05-31')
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

const open = (path: string) => session.page.goto(`${environment().webUrl}${path}`)

/** The accounts of a screen, the kinds inside each and the lines under them, in the order shown. */
async function listed(path: string): Promise<string[]> {
  await open(path)
  const shown = []
  for (const region of await session.page.getByRole('region').all()) {
    const account = await region.getByRole('heading', { level: 2 }).innerText()
    if (account === 'À confirmer') continue
    shown.push(account)
    for (const entry of await region.locator('h3, [data-commitment] p:first-of-type').all()) {
      const text = await entry.innerText()
      // A line's attributes are paragraphs too, hidden at this width.
      if (await entry.isVisible()) shown.push(`  ${text}`)
    }
  }
  return shown
}

/** The criteria the menu of an order offers, opened from the button that names the one in force. */
async function offered(path: string, current: string): Promise<string[]> {
  await open(path)
  await session.page
    .getByRole('button', { name: `Trier : ${current}` })
    .first()
    .click()
  const items = await session.page.getByRole('menuitem').allInnerTexts()
  await session.page.keyboard.press('Escape')
  return items.map(plain)
}

/** The lines of one kind of the current account, under an order. */
async function kindOf(path: string, account: string, kind?: string): Promise<string[]> {
  const shown = await listed(path)
  const from = shown.indexOf(account) + 1
  const lines = shown.slice(from)
  const start = kind ? lines.indexOf(`  ${kind}`) + 1 : 0
  const rest = lines.slice(start)
  const end = rest.findIndex((line) => !line.startsWith('  ') || /Abonnements|Financements/.test(line))
  return (end === -1 ? rest : rest.slice(0, end)).map((line) => line.trim())
}

test('the recurring expenses group by account, then by kind, and say on each line what sets it apart', async () => {
  assert.deepEqual(await listed('/recurring-expenses'), [
    // The heaviest account first.
    'Compte joint',
    '  Abonnements',
    '  Parking',
    '  Financements',
    '  Vélo',
    'Compte courant',
    '  Abonnements',
    '  Panier',
    '  Assurance',
    '  Box',
    '  Cinéma',
    '  Financements',
    '  Canapé',
    '  Matelas',
    '  Lave-linge',
  ])
  const rows = await session.page.locator('[data-commitment]').allInnerTexts()
  assert.deepEqual(rows.map(plain), [
    'Parking | −70,00 € | à juger',
    '0% | Vélo | 0 sur 6 · reste 2 100 € sur 2 100 € | −350,00 €',
    'Panier | chaque semaine · ≈ 52,00 €/mois | −12,00 € | à juger',
    'Assurance | tous les 3 mois · ≈ 32,00 €/mois | −96,00 € | à juger',
    'Box | −30,00 € | à juger',
    'Cinéma | Carte bleue | −10,00 € | à juger',
    '0% | Canapé | 0 sur 3 · reste 300 € sur 300 € | −100,00 €',
    '0% | Matelas | 0 sur 12 · reste 600 € sur 600 € | −50,00 €',
    '0% | Lave-linge | 0 sur 2 · reste 240 € sur 240 € | −120,00 €',
  ])
})

test('the subscriptions order by monthly cost, billed amount, next date or name', async () => {
  assert.deepEqual(await offered('/recurring-expenses', 'Coût mensuel'), [
    'Coût mensuel',
    'Montant facturé',
    'Prochaine échéance',
    'Nom',
  ])
  for (const [query, expected] of [
    ['', ['Panier', 'Assurance', 'Box', 'Cinéma']],
    ['?subscriptions=amount-desc', ['Assurance', 'Box', 'Panier', 'Cinéma']],
    ['?subscriptions=next-asc', ['Box', 'Panier', 'Cinéma', 'Assurance']],
    ['?subscriptions=label-asc', ['Assurance', 'Box', 'Cinéma', 'Panier']],
    ['?subscriptions=label-desc', ['Panier', 'Cinéma', 'Box', 'Assurance']],
  ] as const)
    assert.deepEqual(
      await kindOf(`/recurring-expenses${query}`, 'Compte courant', 'Abonnements'),
      expected,
      query,
    )
})

test('the financings order by next date, remaining due, instalment or name', async () => {
  assert.deepEqual(await offered('/recurring-expenses', 'Prochaine échéance'), [
    'Prochaine échéance',
    'Restant dû',
    'Mensualité',
    'Nom',
  ])
  for (const [query, expected] of [
    ['', ['Canapé', 'Matelas', 'Lave-linge']],
    ['?financings=remaining-desc', ['Matelas', 'Canapé', 'Lave-linge']],
    ['?financings=amount-desc', ['Lave-linge', 'Canapé', 'Matelas']],
    ['?financings=label-asc', ['Canapé', 'Lave-linge', 'Matelas']],
    ['?financings=next-desc', ['Lave-linge', 'Matelas', 'Canapé']],
  ] as const)
    assert.deepEqual(
      await kindOf(`/recurring-expenses${query}`, 'Compte courant', 'Financements'),
      expected,
      query,
    )
})

test('the incomes group by account and order by monthly equivalent, amount, next date or name', async () => {
  assert.deepEqual(await listed('/recurring-income'), [
    'Compte courant',
    '  Salaire',
    '  Bourse',
    '  Allocation',
    'Compte joint',
    '  Loyer perçu',
  ])
  assert.deepEqual(await offered('/recurring-income', 'Équivalent mensuel'), [
    'Équivalent mensuel',
    'Montant versé',
    'Prochaine échéance',
    'Nom',
  ])
  for (const [query, expected] of [
    ['?sources=amount-asc', ['Allocation', 'Bourse', 'Salaire']],
    ['?sources=next-asc', ['Allocation', 'Salaire', 'Bourse']],
    ['?sources=label-asc', ['Allocation', 'Bourse', 'Salaire']],
  ] as const)
    assert.deepEqual(await kindOf(`/recurring-income${query}`, 'Compte courant'), expected, query)
})

test('the scheduled placements order by monthly saving, amount, next date or name', async () => {
  const plans = async (query: string) => {
    await open(`/investments${query}`)
    await session.page.getByRole('heading', { name: 'Versements programmés' }).click()
    return session.page.locator('[data-commitment] p:first-of-type').allInnerTexts()
  }
  assert.deepEqual(await offered('/investments', 'Épargne mensuelle'), [
    'Épargne mensuelle',
    'Montant versé',
    'Prochaine échéance',
    'Nom',
  ])
  for (const [query, expected] of [
    ['', ['Versement Monde', 'Versement Europe', 'Versement Obligations']],
    ['?plans=amount-asc', ['Versement Obligations', 'Versement Europe', 'Versement Monde']],
    ['?plans=next-asc', ['Versement Europe', 'Versement Obligations', 'Versement Monde']],
    ['?plans=label-asc', ['Versement Europe', 'Versement Monde', 'Versement Obligations']],
  ] as const)
    assert.deepEqual(await plans(query), expected, query)
})

test('what is over folds away with the day it ended', async () => {
  for (const [path, title, expected] of [
    [
      '/recurring-expenses',
      'Terminés',
      'Terminés | 1 résilié · 1 soldé | Téléphone | soldé le 03/05/26 | 50,00 € | Salle de sport | résilié le 01/06/26 | 25,00 €',
    ],
    ['/recurring-income', 'Arrêtés', 'Arrêtés | 1 | Ancien loyer | arrêté le 31/05/26 | 400,00 €'],
  ] as const) {
    await open(path)
    const fold = session.page.locator('details', {
      has: session.page.getByRole('heading', { name: title, exact: true }),
    })
    await fold.locator('summary').click()
    assert.equal(plain(await fold.innerText()), expected)
  }
})

/** The lines of the card of what is to confirm, and of the panel of what is ahead: each names what it is and when it was expected. */
async function waiting(path: string): Promise<{ due: string[]; ahead: string[] }> {
  await open(path)
  const card = session.page.getByRole('region', { name: 'À confirmer', exact: true })
  const due = await linesIn(card)
  await card.getByRole('button', { name: /^À venir/ }).click()
  const panel = session.page.getByRole('dialog', { name: 'À venir' })
  await panel.waitFor()
  return { due, ahead: await linesIn(panel) }
}

/** Each pending line as its name, the day it was expected and the account or the accounts it moves. */
async function linesIn(scope: Locator): Promise<string[]> {
  const text = plain(await scope.innerText()).split(' | ')
  return text.flatMap((part, index) =>
    part.includes('attendu le ') ? [`${text[index - 1]} · ${part.slice(part.indexOf('attendu le '))}`] : [],
  )
}

test('the recurring expenses to confirm are listed oldest first, those ahead apart', async () => {
  const { due, ahead } = await waiting('/recurring-expenses')
  assert.deepEqual(due, [
    'Canapé · attendu le 02/06/26 · prélèvement sur Compte courant',
    'Box · attendu le 05/06/26 · prélèvement sur Compte courant',
    'Matelas · attendu le 12/06/26 · prélèvement sur Compte courant',
  ])
  assert.deepEqual(ahead, [
    'Panier · attendu le 18/06/26 · prélèvement sur Compte courant',
    'Cinéma · attendu le 28/06/26 · prélèvement sur Compte courant',
    'Parking · attendu le 01/07/26 · prélèvement sur Compte joint',
    'Box · attendu le 05/07/26 · prélèvement de 30,00 € sur Compte courant',
    'Assurance · attendu le 20/07/26 · prélèvement sur Compte courant',
    'Cinéma · attendu le 28/07/26 · prélèvement de 10,00 € sur Compte courant',
  ])
})

test('the recurring incomes to confirm are listed oldest first, those ahead apart', async () => {
  const { due, ahead } = await waiting('/recurring-income')
  assert.deepEqual(due, [
    'Allocation · attendu le 03/06/26 · entrée sur Compte courant',
    'Loyer perçu · attendu le 10/06/26 · entrée sur Compte joint',
  ])
  assert.deepEqual(ahead, [
    'Salaire · attendu le 25/06/26 · entrée sur Compte courant',
    'Bourse · attendu le 02/07/26 · entrée sur Compte courant',
    'Allocation · attendu le 03/07/26 · entrée de 150,00 € sur Compte courant',
    'Loyer perçu · attendu le 10/07/26 · entrée de 500,00 € sur Compte joint',
    'Salaire · attendu le 25/07/26 · entrée de 2 000,00 € sur Compte courant',
  ])
})

test('the placements to confirm are listed oldest first, those ahead apart', async () => {
  const { due, ahead } = await waiting('/investments')
  assert.deepEqual(due, [
    'Versement Europe · attendu le 08/06/26 · versement de 80,00 € de Compte courant vers PEA · achète Fonds Monde',
    'Versement Obligations · attendu le 12/06/26 · versement de 40,00 € de Compte courant vers PEA · achète Fonds Monde',
  ])
  assert.deepEqual(ahead, [
    'Versement Monde · attendu le 20/06/26 · versement de 150,00 € de Compte courant vers PEA · achète Fonds Monde',
    'Versement Europe · attendu le 08/07/26 · versement de 80,00 € de Compte courant vers PEA · achète Fonds Monde',
    'Versement Obligations · attendu le 12/07/26 · versement de 40,00 € de Compte courant vers PEA · achète Fonds Monde',
    'Versement Monde · attendu le 20/07/26 · versement de 150,00 € de Compte courant vers PEA · achète Fonds Monde',
  ])
})
