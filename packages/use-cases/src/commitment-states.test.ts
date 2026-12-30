import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { accounts, contextFor, createSubscription } from '@abacus/application'
import { type CaseUser, eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What the commitment screens say by how much there is to say: nothing yet, a
 * single line, what is over. Then what the overview and the page of a card show
 * of the commitments.
 */

type Page = Awaited<ReturnType<typeof signedInPage>>['page']

const plain = (text: string) =>
  text
    .replace(/[\u202f\u00a0]/g, ' ')
    .split(/\s*[\n\t]+\s*/)
    .filter(Boolean)
    .join(' | ')

/** What a screen says under its title. */
type Read = (path: string) => Promise<string>

/** A test as someone of its own: the tests run in any order, and none sees what another declares. */
function as(
  name: string,
  arrange: (steps: Steps, user: CaseUser) => Promise<void>,
  body: (read: Read, page: Page) => Promise<void>,
) {
  test(name, async () => {
    const user = await newUser()
    const preparation = await preparationDriver().open(user)
    await arrange(preparation.steps as Steps, user)
    await preparation.close()
    const session = await signedInPage(environment(), user)
    try {
      await session.page.setViewportSize({ width: 1500, height: 900 })
      const read: Read = async (path) => {
        await session.page.goto(`${environment().webUrl}${path}`)
        return plain(await session.page.locator('main').last().innerText())
      }
      await body(read, session.page)
    } finally {
      await session.close()
    }
  })
}

after(async () => {
  await preparationDriver().shutdown?.()
})

const checking = { account: 'Compte courant' }
const anAccount = (steps: Steps) =>
  steps.createAccount({ name: 'Compte courant', opening: eur('5000.00'), openedOn: '2026-01-01' })
/** The overview shows its figures once something is spent. */
const aPurchase = (steps: Steps) =>
  steps.declareExpense({ ...checking, payee: 'Primeur', amount: eur('8.00'), on: '2026-06-02' })

as(
  'with nothing declared, each screen says so and invites to declare',
  async () => {},
  async (read) => {
    assert.equal(
      await read('/recurring-expenses'),
      'Coût mensuel | 0,00€/mois | Abonnements | 0€/mois | 0 en cours | Financements | 0€/mois | aucun en cours | ' +
        'Économisable | 0€/mois | ' +
        'Aucune dépense récurrente : « Ajouter » en déclare une, abonnement ou paiement en plusieurs fois.',
    )
    assert.equal(
      await read('/recurring-income'),
      'Revenu mensuel | 0,00€/mois | ' +
        'Aucun revenu récurrent déclaré. Ton salaire ici, et la projection devient utile.',
    )
    assert.equal(
      await read('/investments'),
      'Aucun compte d’investissement. Crée-le dans Comptes, puis déclare ici ce que tu y détiens.',
    )
  },
)

as(
  'a single line carries no order and no total of its kind, and waits to be judged',
  async (steps) => {
    await anAccount(steps)
    await aPurchase(steps)
    await steps.createSubscription({
      label: 'Box',
      payee: 'Fibre et Cie',
      ...checking,
      amount: eur('30.00'),
      firstDueOn: '2026-07-05',
    })
    await steps.createRecurringIncome({
      label: 'Salaire',
      payer: 'Atelier Sud',
      ...checking,
      amount: eur('2000.00'),
      firstDueOn: '2026-07-25',
    })
  },
  async (read, page) => {
    const expenses = await read('/recurring-expenses')
    assert.match(
      expenses,
      /Financements \| 0€\/mois \| aucun en cours \| Économisable \| 0€\/mois \| 1 abonnement à juger \|/,
    )
    assert.match(expenses, /−30,00 €\/mois \| Abonnements \| Box \| −30,00 € \| à juger$/)
    assert.equal(await page.getByRole('button', { name: /^Trier/ }).count(), 0)
    assert.match(
      await read('/recurring-income'),
      /\| Compte courant \| auj\. \| .* \| Salaire \| \+2 000,00 €$/,
    )
    assert.equal(await page.getByRole('button', { name: /^Trier/ }).count(), 0)
    assert.match(await read('/'), /\| Engagé \| 30,00€\/mois \| 1 abonnement \|/)
  },
)

as(
  'once every subscription is judged essential, nothing is left to save',
  async (steps) => {
    await anAccount(steps)
    for (const [label, firstDueOn] of [
      ['Box', '2026-07-05'],
      ['Énergie', '2026-07-08'],
    ] as const) {
      await steps.createSubscription({
        label,
        payee: 'Fibre et Cie',
        ...checking,
        amount: eur('30.00'),
        firstDueOn,
      })
      await steps.judgeSubscription({ subscription: label, judgment: 'essential' })
    }
  },
  async (read) => {
    assert.match(await read('/recurring-expenses'), /Économisable \| 0€\/mois \| tout est essentiel \|/)
  },
)

as(
  'what is over leaves the figures, and keeps the amount it was billed',
  async (steps, user) => {
    await anAccount(steps)
    const context = await contextFor(user.id)
    const [account] = await accounts(context, {})
    for (const [label, currency, direction] of [
      ['Nuage', 'USD', 'outgoing'],
      ['Pension', 'GBP', 'incoming'],
    ] as const) {
      await createSubscription(context, {
        label,
        actor: { name: 'Atelier Sud', create: true },
        accountId: account?.id as string,
        amount: '25.00',
        currency,
        direction,
        periodUnit: 'month',
        firstDueOn: '2026-07-15',
      })
      await steps.endCommitment(label, '2026-06-01')
    }
  },
  async (read, page) => {
    const unfolded = async (path: string, title: string) => {
      const shown = await read(path)
      await page.getByRole('heading', { name: title, exact: true }).click()
      return [shown, plain(await page.locator('details', { hasText: title }).innerText())]
    }
    const [expenses, cancelled] = await unfolded('/recurring-expenses', 'Terminés')
    assert.match(
      expenses as string,
      /^Coût mensuel \| 0,00€\/mois \| Abonnements \| 0€\/mois \| 0 en cours \|/,
    )
    assert.match(expenses as string, /Aucune dépense récurrente/)
    assert.equal(cancelled, 'Terminés | 1 résilié | Nuage | résilié le 01/06/26 | 25,00 $US')
    const [income, stopped] = await unfolded('/recurring-income', 'Arrêtés')
    assert.match(income as string, /^Revenu mensuel \| 0,00€\/mois \| Aucun revenu récurrent/)
    assert.equal(stopped, 'Arrêtés | 1 | Pension | arrêté le 01/06/26 | 25,00 £GB')
  },
)

/** Someone with what falls due of every kind, and a card some of it is billed to. */
async function busy(steps: Steps) {
  await anAccount(steps)
  await aPurchase(steps)
  await steps.createCard({ name: 'Carte bleue', ...checking, expiry: '2028-08', debit: 'immediate' })
  const card = 'Carte bleue'
  const subscribe = (label: string, amount: string, firstDueOn: string, more = {}) =>
    steps.createSubscription({
      label,
      payee: 'Atelier Sud',
      ...checking,
      amount: eur(amount),
      firstDueOn,
      ...more,
    })
  await subscribe('Nuage', '', '2026-09-01', {
    amount: { amount: '120.00', currency: 'USD' },
    every: { unit: 'year', count: 1 },
    card,
  })
  await subscribe('Eau', '30.00', '2026-07-07', { every: { unit: 'month', count: 3 } })
  await subscribe('Loyer', '800.00', '2026-05-05')
  await subscribe('Cinéma', '10.00', '2026-06-28', { card })
  await steps.judgeSubscription({ subscription: 'Cinéma', judgment: 'reducible' })
  await steps.createFinancing({
    label: 'Casque',
    creditor: 'Meubles Martin',
    ...checking,
    total: eur('300.00'),
    instalments: 3,
    firstDueOn: '2026-05-20',
    card,
  })
  await steps.confirmOccurrence('Casque')
  await steps.createRecurringIncome({
    label: 'Salaire',
    payer: 'Atelier Sud',
    ...checking,
    amount: eur('2000.00'),
    firstDueOn: '2026-06-10',
  })
  await steps.createInvestmentAccount({ name: 'PEA' })
  await steps.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
  await steps.createInvestmentPlan({
    label: 'Versement Monde',
    from: 'Compte courant',
    to: 'PEA',
    asset: 'Fonds Monde',
    amount: eur('100.00'),
    firstDueOn: '2026-06-12',
  })
}

as(
  'the overview counts what is due by where it is confirmed, then lists the six commitments that fall next',
  busy,
  async (read) => {
    const shown = await read('/')
    const between = (from: string, to: string) => shown.slice(shown.indexOf(from), shown.indexOf(to))
    // Two rents, one salary, one placement; what is ahead is not counted.
    assert.ok(
      between('À faire', '1 compte à pointer').startsWith(
        'À faire | 2 prélèvements à confirmer | depuis le 05/05/26 | 1 versement à confirmer | depuis le 10/06/26 | ' +
          '1 versement programmé à confirmer | depuis le 12/06/26 |',
      ),
      shown,
    )
    assert.equal(
      shown.slice(shown.lastIndexOf('À venir')),
      [
        'À venir',
        '05/05/26 | Loyer | −800,00 €',
        '10/06/26 | Salaire | +2 000,00 €',
        '12/06/26 | Versement Monde | −100,00 €',
        '20/06/26 | Casque1/3 échéances | −100,00 €',
        '28/06/26 | Cinéma | réductible | −10,00 €',
        '07/07/26 | Eau | −30,00 €',
      ].join(' | '),
    )
  },
)

as(
  'the page of a card lists what it is billed, next first, at its cost a month in euros',
  busy,
  async (read, page) => {
    await read('/accounts')
    await read((await page.locator('a[href^="/accounts/cards/"]').first().getAttribute('href')) as string)
    const billed = page
      .getByRole('heading', { name: 'Dépenses récurrentes' })
      .locator('xpath=ancestor::section[1]')
    await billed.waitFor()
    assert.equal(
      plain(await billed.innerText()),
      [
        'Dépenses récurrentes',
        'Casque | prochaine le 20/06/26 · 1/3 payées | −100,00 € /mois',
        'Cinéma | prochaine le 28/06/26 | −10,00 € /mois',
        'Nuage | prochaine le 01/09/26 | −8,60 € /mois',
      ].join(' | '),
    )
  },
)

as(
  'a gesture refused comes back to its page with its reason, which its address then forgets',
  async (steps) => {
    await busy(steps)
    await steps.createActivity({ name: 'Conseil', startedOn: '2026-01-01', accounts: ['Compte courant'] })
    await steps.createCategory({ name: 'Cotisations' })
    // Without a rule, the screen of an activity has no gesture to refuse.
    await steps.createLevy({
      activity: 'Conseil',
      name: 'Cotisations sociales',
      kind: 'social',
      validFrom: '2026-01-01',
      rate: '20',
      period: 'month',
      source: { url: 'https://example.test/rule', readOn: '2026-06-01' },
      settledIn: 'Cotisations',
    })
  },
  async (read, page) => {
    const reason = page.getByText('Le montant est refusé', { exact: true })
    for (const path of [
      '/recurring-expenses',
      '/recurring-income',
      '/investments',
      '/movements?sort=amount',
      '/activity',
    ]) {
      await read(
        `${path}${path.includes('?') ? '&' : '?'}error=${encodeURIComponent('Le montant est refusé')}`,
      )
      assert.equal(await reason.count(), 1, path)
      await page.waitForURL(`${environment().webUrl}${path}`)
      assert.equal(await reason.count(), 1, path)
      await page.reload()
      assert.equal(await reason.count(), 0, path)
    }
  },
)

as(
  'money received is offered the expenses still running, and no income, plan or commitment that is over',
  async (steps) => {
    await busy(steps)
    await steps.createSubscription({
      label: 'Presse',
      payee: 'Le Quotidien',
      ...checking,
      amount: eur('12.00'),
      firstDueOn: '2026-07-05',
    })
    await steps.endCommitment('Presse', '2026-06-01')
    await steps.createFinancing({
      label: 'Lampe',
      creditor: 'Meubles Martin',
      ...checking,
      total: eur('60.00'),
      instalments: 2,
      firstDueOn: '2026-04-01',
    })
    for (let line = 0; line < 2; line++) await steps.confirmOccurrence('Lampe')
  },
  async (read, page) => {
    await read('/movements')
    await page.getByRole('button', { name: 'Déclarer', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Déclarer un mouvement' })
    await panel.getByRole('tab', { name: 'Revenu' }).click()
    await panel.getByRole('button', { name: 'Relier à ce qu’il rembourse ou couvre' }).click()
    await panel.getByRole('combobox', { name: 'Rembourse' }).click()
    const offered = page.getByRole('option', { name: /\((abonnement|financement)\)$/ })
    await offered.first().waitFor()
    assert.deepEqual((await offered.allInnerTexts()).toSorted(), [
      'Casque (financement)',
      'Cinéma (abonnement)',
      'Eau (abonnement)',
      'Loyer (abonnement)',
      'Nuage (abonnement)',
    ])
  },
)

as(
  'a plan written out of order is read from its oldest line',
  async (steps) => {
    await anAccount(steps)
    await aPurchase(steps)
    await steps.createFinancing({
      label: 'Cuisine',
      creditor: 'Meubles Martin',
      ...checking,
      total: eur('600.00'),
      instalments: 3,
      firstDueOn: '2026-08-20',
      plan: [
        { dueOn: '2026-08-20', amount: eur('100.00') },
        { dueOn: '2026-06-10', amount: eur('200.00') },
        { dueOn: '2026-07-12', amount: eur('300.00') },
      ],
    })
  },
  async (read, page) => {
    assert.match(await read('/'), /\| 10\/06\/26 \| Cuisine0\/3 échéances \| −200,00 €$/)
    const expenses = await read('/recurring-expenses')
    assert.match(expenses, /^Coût mensuel \| 200,00€\/mois \|/)
    assert.match(expenses, /\| 0% \| Cuisine \| 0 sur 3 · reste 600 € sur 600 € \| −200,00 €$/)
    const rail = page.getByRole('button', { name: 'Cuisine : 1 échéance à confirmer, prochaine le 12/07/26' })
    assert.equal(await rail.count(), 1)
  },
)

as(
  'two lines that tie read by name, wherever they are listed',
  async (steps) => {
    await anAccount(steps)
    await aPurchase(steps)
    // Neither the order they were declared in nor its reverse.
    for (const label of ['Musique', 'Zoo', 'Aquarium'])
      await steps.createSubscription({
        label,
        payee: 'Atelier Sud',
        ...checking,
        amount: eur('10.00'),
        firstDueOn: '2026-06-08',
      })
  },
  async (read) => {
    const inOrder = (text: string) => text.match(/Musique|Zoo|Aquarium/g)
    const byName = ['Aquarium', 'Musique', 'Zoo']
    assert.deepEqual(inOrder(await read('/')), byName)
    // To confirm first, then the lines, whichever way the order runs.
    for (const query of ['', '?subscriptions=next-desc'])
      assert.deepEqual(inOrder(await read(`/recurring-expenses${query}`)), [...byName, ...byName], query)
  },
)
