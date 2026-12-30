import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import {
  accounts,
  changeCommitmentAccount,
  commitments,
  contextFor,
  createFinancing,
  createSubscription,
  declareMovement,
} from '@abacus/application'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What each line of the commitment screens says beside its name and its amount:
 * the account of each date, who pays part of it back, what covers a plan, and
 * the dates its rail draws. Then what an occurrence to confirm says and asks.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session
/** The commitments by name, for a link that leads to one. */
let ids: Map<string, string>

const named = (name: string) => ({ name, create: true })

before(async () => {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  for (const name of ['Compte courant', 'Compte joint'])
    await arrange.createAccount({ name, opening: eur('5000.00'), openedOn: '2026-01-01' })
  await arrange.createInvestmentAccount({ name: 'PEA' })
  await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })

  const context = await contextFor(user.id)
  const accountIds = new Map((await accounts(context, {})).map((a) => [a.name, a.id]))
  const checking = accountIds.get('Compte courant') as string
  const joint = accountIds.get('Compte joint') as string
  const subscribe = async (
    label: string,
    amount: string,
    firstDueOn: string,
    more: Partial<Parameters<typeof createSubscription>[1]> = {},
  ) => {
    const { commitment } = await createSubscription(context, {
      label,
      actor: named('Atelier Sud'),
      accountId: checking,
      amount,
      periodUnit: 'month',
      firstDueOn,
      ...more,
    })
    return commitment.id
  }
  const alex = (amount: string) => ({ debtor: named('Alex'), amount })

  // One that will change account, one that did with an occurrence left before.
  const moving = await subscribe('Box', '30.00', '2026-07-05')
  await changeCommitmentAccount(context, { id: moving, accountId: joint, effectiveOn: '2026-07-20' })
  const moved = await subscribe('Parking', '70.00', '2026-06-05')
  await changeCommitmentAccount(context, { id: moved, accountId: joint, effectiveOn: '2026-06-10' })
  await subscribe('Panier', '12.00', '2026-06-18', { periodUnit: 'week', refundShares: [alex('2.00')] })
  await subscribe('Hébergement', '20.00', '2026-06-28', { currency: 'USD', refundShares: [alex('5.00')] })
  await subscribe('Assurance', '120.00', '2027-03-01', { periodUnit: 'year' })
  await subscribe('Musique', '10.00', '2026-04-12', {
    judgment: 'to_cancel',
    judgmentNote: 'Presque plus écoutée',
  })
  // Due on the last day a rail draws, and the day after.
  await subscribe('Trentième jour', '5.00', '2026-07-15')
  await subscribe('Trente et unième', '5.00', '2026-07-16')

  const finance = async (
    label: string,
    lines: [dueOn: string, amount: string][],
    refundShares?: Parameters<typeof createFinancing>[1]['refundShares'],
  ) => {
    const { commitment } = await createFinancing(context, {
      label,
      actor: named('Meubles Martin'),
      accountId: checking,
      installmentsTotal: lines.length,
      installments: lines.map(([dueOn, amount]) => ({ dueOn, amount })),
      firstDueOn: lines[0]?.[0] as string,
      refundShares,
    })
    return commitment.id
  }
  await finance('Cuisine', [
    ['2026-06-01', '100.00'],
    ['2026-06-08', '300.00'],
    ['2026-09-01', '200.00'],
  ])
  await finance('Canapé', [
    ['2026-05-10', '100.00'],
    ['2026-06-10', '250.00'],
    ['2026-07-01', '50.00'],
    ['2026-07-09', '80.00'],
  ])
  await arrange.confirmOccurrence('Canapé')
  const ofTotal = [{ ...alex('500.00'), perOccurrence: false }]
  await finance(
    'Vélo',
    [
      ['2026-07-02', '600.00'],
      ['2026-08-02', '600.00'],
    ],
    ofTotal,
  )
  // Two fifths paid, and three fifths of the half Alex owes came back.
  const claimed = await finance(
    'Lave-linge',
    ['2026-04-02', '2026-05-02', '2026-07-03', '2026-08-02', '2026-09-02'].map((dueOn) => [dueOn, '200.00']),
    ofTotal,
  )
  await arrange.confirmOccurrence('Lave-linge')
  await arrange.confirmOccurrence('Lave-linge')
  const listed = (await commitments(context, {})).commitments
  await declareMovement(context, {
    happenedOn: '2026-06-03',
    amount: '300.00',
    sourceActor: named('Alex'),
    targetAccountId: checking,
    refundsShareId: listed.find((c) => c.id === claimed)?.shares[0]?.id,
  })
  // Money received ahead, the first installment drawn from it.
  await finance('Téléviseur', [
    ['2026-05-25', '200.00'],
    ['2026-07-04', '200.00'],
    ['2026-08-04', '200.00'],
  ])
  await arrange.receiveForCommitment({
    commitment: 'Téléviseur',
    account: 'Compte courant',
    payer: 'Mamie',
    amount: eur('300.00'),
    on: '2026-05-20',
  })
  await arrange.confirmOccurrence('Téléviseur')

  await subscribe('Salaire', '2000.00', '2026-06-25', { direction: 'incoming' })
  await subscribe('Pension', '1000.00', '2026-06-10', { direction: 'incoming', currency: 'USD' })
  const rent = await subscribe('Loyer perçu', '900.00', '2026-07-10', {
    direction: 'incoming',
    accountId: joint,
    periodCount: 3,
  })
  await changeCommitmentAccount(context, { id: rent, accountId: checking, effectiveOn: '2026-08-01' })
  await arrange.createInvestmentPlan({
    label: 'Versement Monde',
    from: 'Compte courant',
    to: 'PEA',
    asset: 'Fonds Monde',
    amount: eur('150.00'),
    firstDueOn: '2026-06-12',
  })
  await arrange.changeCommitmentAccount({
    commitment: 'Versement Monde',
    account: 'Compte joint',
    on: '2026-07-01',
  })

  ids = new Map((await commitments(context, {})).commitments.map((c) => [c.label, c.id]))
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
const row = (label: string) => session.page.locator(`[data-commitment="${ids.get(label)}"]`)
const line = async (label: string) => plain(await row(label).innerText())

/** Under which account a line is listed. */
const accountOf = async (label: string) =>
  row(label).locator('xpath=ancestor::section[1]').getByRole('heading', { level: 2 }).innerText()

/**
 * The days a rail places a dot on, `late` for the lane before today and
 * `beyond` for its far edge. Today sits at a tenth of the rail, thirty days
 * ahead at its end.
 */
async function rail(label: string): Promise<{ said: string; dots: string[] }> {
  const button = row(label).getByRole('button', { name: `${label} :` })
  const dots = await button.locator(':scope > span').evaluateAll((spans) =>
    spans.map((span) => {
      const { left } = span.style
      if (left === '') return 'beyond'
      if (left === '5%') return 'late'
      const days = Math.round(((Number.parseFloat(left) - 10) / 90) * 30)
      return new Date(Date.UTC(2026, 5, 15 + days)).toISOString().slice(0, 10)
    }),
  )
  return { said: plain((await button.getAttribute('aria-label')) ?? ''), dots }
}

/** The arcs a ring draws, each from and to a share of the plan, in percent. */
const ring = (label: string) =>
  row(label)
    .getByRole('img')
    .locator('circle')
    .evaluateAll((circles) =>
      circles.slice(1).map((circle) => {
        const dash = (circle.getAttribute('stroke-dasharray') ?? '').split(' ').map(Number)
        const around = dash.at(-1) as number
        const [from, length] =
          dash.length === 1
            ? [0, around - Number(circle.getAttribute('stroke-dashoffset'))]
            : [dash[1] as number, dash[2] as number]
        return [from, from + length].map((at) => Math.round((at / around) * 100)).join('-')
      }),
    )

test('a line stands under the account of today, and says the one it moves to and when', async () => {
  await open('/recurring-expenses')
  assert.equal(await accountOf('Box'), 'Compte courant')
  assert.equal(await line('Box'), 'Box | passe sur Compte joint le 20/07/26 | −30,00 € | à juger')
  assert.equal(await accountOf('Parking'), 'Compte joint')
  assert.equal(await line('Parking'), 'Parking | −70,00 € | à juger')

  await open('/recurring-income')
  assert.equal(await accountOf('Loyer perçu'), 'Compte joint')
  assert.equal(
    await line('Loyer perçu'),
    'Loyer perçu | tous les 3 mois · ≈ 300,00 €/mois | passe sur Compte courant le 01/08/26 | +900,00 €',
  )

  await open('/investments')
  await session.page.getByRole('heading', { name: 'Versements programmés' }).click()
  assert.equal(
    await line('Versement Monde'),
    'Versement Monde | par mois | prochaine le 12/06/26 | passe sur Compte joint le 01/07/26 | ' +
      'vers PEA · achète Fonds Monde | −150,00 €',
  )
})

test('an occurrence keeps the account of its own date across a move', async () => {
  await open('/recurring-expenses')
  const card = session.page.getByRole('region', { name: 'À confirmer', exact: true })
  assert.match(
    plain(await card.innerText()),
    /Parking \| juin 2026 · attendu le 05\/06\/26 · prélèvement sur Compte courant \| Confirmer/,
  )
  await card.getByRole('button', { name: /^À venir/ }).click()
  assert.match(
    plain(await session.page.getByRole('dialog', { name: 'À venir' }).innerText()),
    /Parking \| juillet 2026 · attendu le 05\/07\/26 · prélèvement de 70,00 € sur Compte joint \| après l’échéance du 05\/06\/26/,
  )
})

test('a subscription says who pays part of each occurrence back, and why it was judged so', async () => {
  await open('/recurring-expenses')
  assert.equal(
    await line('Panier'),
    'Panier | 2,00 € attendus de Alex à chaque échéance | chaque semaine · ≈ 52,00 €/mois | −12,00 € | à juger',
  )
  // In the currency billed; only what it comes to a month is in euros.
  assert.equal(
    await line('Hébergement'),
    'Hébergement | 5,00 $US attendus de Alex à chaque échéance | chaque mois · ≈ 17,20 €/mois | −20,00 $US | à juger',
  )
  // The selector says a judgment once the page runs.
  await row('Musique').getByText('à résilier').waitFor()
  assert.equal(await line('Musique'), 'Musique | « Presque plus écoutée » | −10,00 € | à résilier')
})

test('a plan says how far it has run, what covers it, and draws both', async () => {
  await open('/recurring-expenses')
  // Uneven: counted in lines, added up in money.
  assert.match(await line('Canapé'), /^25% \| Canapé \| 1 sur 4 · reste 380 € sur 480 € \|/)
  assert.deepEqual(await ring('Canapé'), ['0-25'])
  assert.equal(
    await line('Vélo'),
    '0% | Vélo | Alex doit 500,00 € sur le total | 0 sur 2 · reste 1 200 € sur 1 200 € | −600,00 €',
  )
  // Half of what is paid is covered, the rest of what came back is ahead.
  assert.equal(
    await line('Lave-linge'),
    '40% | Lave-linge | 200,00 € couverts par Alex · 100,00 € reçus d’avance | ' +
      '2 sur 5 · reste 600 € sur 1 000 € | −200,00 €',
  )
  assert.deepEqual(await ring('Lave-linge'), ['40-50', '0-20', '20-40'])
  assert.equal(
    await line('Téléviseur'),
    '33% | Téléviseur | Réserve : 100,00 € restants sur 300,00 € reçus | ' +
      '1 sur 3 · reste 400 € sur 600 € | −200,00 €',
  )
  assert.deepEqual(await ring('Téléviseur'), ['33-50', '0-33', '33-33'])
})

test('a rail draws the days of the thirty to come, and the first one past them when none falls inside', async () => {
  await open('/recurring-expenses')
  for (const [label, said, dots] of [
    ['Box', 'Box : prochaine le 05/07/26', ['2026-07-05']],
    ['Panier', 'Panier : prochaine le 18/06/26', ['2026-06-18', '2026-06-25', '2026-07-02', '2026-07-09']],
    ['Musique', 'Musique : 3 échéances à confirmer, prochaine le 12/07/26', ['late', '2026-07-12']],
    ['Trentième jour', 'Trentième jour : prochaine le 15/07/26', ['2026-07-15']],
    ['Trente et unième', 'Trente et unième : prochaine le 16/07/26', ['beyond']],
    ['Assurance', 'Assurance : prochaine le 01/03/27', ['beyond']],
    // Read line by line, those already paid left out.
    [
      'Canapé',
      'Canapé : 1 échéance à confirmer, prochaine le 01/07/26',
      ['late', '2026-07-01', '2026-07-09'],
    ],
    ['Cuisine', 'Cuisine : 2 échéances à confirmer, prochaine le 01/09/26', ['late', 'beyond']],
  ] as const)
    assert.deepEqual(await rail(label), { said, dots }, label)

  await open('/recurring-income')
  assert.deepEqual(await rail('Pension'), {
    said: 'Pension : 1 échéance à confirmer, prochaine le 10/07/26',
    dots: ['late', '2026-07-10'],
  })
  assert.deepEqual(await rail('Loyer perçu'), {
    said: 'Loyer perçu : prochaine le 10/07/26',
    dots: ['2026-07-10'],
  })
})

test('an expense to confirm offers its own amount, and one that waits says which it waits for', async () => {
  await open('/recurring-expenses')
  const card = session.page.getByRole('region', { name: 'À confirmer', exact: true })
  assert.equal(
    plain(await card.innerText()),
    [
      'À confirmer',
      'Musique | avril 2026 · attendu le 12/04/26 · prélèvement sur Compte courant | Confirmer',
      'Musique | mai 2026 · attendu le 12/05/26 · prélèvement de 10,00 € sur Compte courant | après l’échéance du 12/04/26',
      'Cuisine | juin 2026 · attendu le 01/06/26 · prélèvement sur Compte courant | Confirmer',
      'Parking | juin 2026 · attendu le 05/06/26 · prélèvement sur Compte courant | Confirmer',
      'Cuisine | juin 2026 · attendu le 08/06/26 · prélèvement de 300,00 € sur Compte courant | après l’échéance du 01/06/26',
      'Canapé | juin 2026 · attendu le 10/06/26 · prélèvement sur Compte courant | Confirmer',
      'Musique | juin 2026 · attendu le 12/06/26 · prélèvement de 10,00 € sur Compte courant | après l’échéance du 12/04/26',
      'À venir | 8',
    ].join(' | '),
  )
  const offered = card.getByRole('textbox', { name: 'Montant réellement prélevé', exact: true })
  assert.deepEqual(await offered.evaluateAll((fields) => fields.map((field) => field.value)), [
    '10,00',
    '100,00',
    '70,00',
    '250,00',
  ])
})

test('an occurrence ahead opens on its date, a weekly one names no month, one in dollars asks the euros', async () => {
  await open('/recurring-expenses')
  await session.page.getByRole('button', { name: /^À venir/ }).click()
  const panel = session.page.getByRole('dialog', { name: 'À venir' })
  const said = plain(await panel.innerText())
  assert.match(
    said,
    /\| Panier \| attendu le 18\/06\/26 · prélèvement sur Compte courant \| 18 juin 2026 \| Confirmer/,
  )
  assert.match(
    said,
    /\| Hébergement \| juin 2026 · attendu le 28\/06\/26 · prélèvement sur Compte courant \| 28 juin 2026 \| Confirmer/,
  )
  const forms = panel.locator('form').filter({ has: session.page.getByRole('button', { name: 'Confirmer' }) })
  const of = (label: string) => forms.filter({ has: session.page.locator(`[value="${ids.get(label)}"]`) })
  assert.equal(await of('Panier').locator('[name="date"]').inputValue(), '2026-06-18')
  assert.equal(
    await of('Panier')
      .getByRole('textbox', { name: /^Euros/ })
      .count(),
    0,
  )
  assert.equal(
    await of('Hébergement').getByRole('textbox', { name: 'Montant réellement prélevé (USD)' }).inputValue(),
    '20,00',
  )
  assert.equal(
    await of('Hébergement')
      .getByRole('textbox', { name: 'Euros réellement débités (optionnel)' })
      .inputValue(),
    '',
  )
})

test('an income to confirm says what comes in, in its currency', async () => {
  await open('/recurring-income')
  assert.equal(await line('Pension'), 'Pension | chaque mois · ≈ 860,00 €/mois | +1 000,00 $US')
  const card = session.page.getByRole('region', { name: 'À confirmer', exact: true })
  assert.equal(
    plain(await card.innerText()),
    'À confirmer | Pension | juin 2026 · attendu le 10/06/26 · entrée sur Compte courant | Confirmer | À venir | 4',
  )
  assert.equal(
    plain(await card.getByRole('textbox', { name: 'Montant réellement reçu (USD)' }).inputValue()),
    '1 000,00',
  )
  assert.equal(
    await card.getByRole('textbox', { name: 'Euros réellement crédités (optionnel)' }).inputValue(),
    '',
  )
})

test('a link that names a commitment lands on its line', async () => {
  for (const [path, label] of [
    ['/recurring-expenses', 'Assurance'],
    ['/recurring-income', 'Salaire'],
    ['/investments', 'Versement Monde'],
  ] as const) {
    await open(`${path}?commitment=${ids.get(label)}`)
    await session.page.locator('[data-focused="true"]').waitFor()
    assert.match(
      plain(await session.page.locator('[data-focused="true"]').innerText()),
      new RegExp(`^${label} `),
    )
  }
})
