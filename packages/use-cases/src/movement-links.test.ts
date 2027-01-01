import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, before, test } from 'node:test'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What the web proposes when a movement is linked to another, before anything is
 * typed and once something is, how it names what an income is tied to, and what
 * the overview says others owe. The use cases pick one proposal they know; here
 * is what the list holds.
 */

let session: Awaited<ReturnType<typeof signedInPage>>

const account = 'Compte courant'
const day = (n: number) => `2026-05-${String(n).padStart(2, '0')}`

before(async () => {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  const arrange = preparation.steps as Steps
  await arrange.createAccount({ name: account, opening: eur('0.00'), openedOn: '2026-01-01' })
  // More than a search finds, the one that is also worth 86.40 the oldest.
  await arrange.declareExpense({ account, amount: eur('86.40'), payee: 'Café Boétie', on: '2026-02-01' })
  for (let n = 1; n <= 21; n++)
    await arrange.declareExpense({ account, amount: eur(`${n}.00`), payee: 'Café Boétie', on: day(n) })
  for (let n = 1; n <= 6; n++)
    await arrange.declareIncome({ account, amount: eur(`${100 + n}.00`), payer: 'Zoé', on: day(n) })

  // Two people owe on one expense, and one of them on a purchase paid in several times.
  const dinner = { counterparty: 'Le Zinc', on: '2026-04-04' }
  await arrange.declareSharedExpense({
    account,
    amount: eur('90.00'),
    payee: dinner.counterparty,
    on: dinner.on,
    shares: [
      { debtor: 'Alex', amount: eur('30.00') },
      { debtor: 'Nora', amount: eur('20.00') },
    ],
  })
  await arrange.refundShare({ expense: dinner, debtor: 'Alex', amount: eur('10.00'), on: '2026-05-28' })
  await arrange.refundShare({ expense: dinner, debtor: 'Nora', amount: eur('5.00'), on: '2026-05-27' })
  await arrange.createFinancing({
    label: 'Vélo',
    creditor: 'Cycles Martin',
    account,
    total: eur('300.00'),
    instalments: 3,
    firstDueOn: '2026-07-01',
    shares: [{ debtor: 'Nora', amount: eur('150.00'), onTotal: true }],
  })
  await arrange.refundShare({ financing: 'Vélo', debtor: 'Nora', amount: eur('50.00'), on: '2026-05-29' })

  // One subscription still runs. The other ended after money was received for it.
  for (const [label, firstDueOn] of [
    ['Salle de sport', '2026-07-10'],
    ['Presse', '2026-06-20'],
  ] as const)
    await arrange.createSubscription({ label, payee: label, account, amount: eur('30.00'), firstDueOn })
  await arrange.createRecurringIncome({
    label: 'Salaire',
    payer: 'ACME',
    account,
    amount: eur('2000.00'),
    firstDueOn: '2026-06-30',
  })
  await arrange.receiveForCommitment({
    commitment: 'Presse',
    account,
    payer: 'Mamie',
    amount: eur('20.00'),
    on: '2026-05-30',
  })
  await arrange.endCommitment('Presse')
  await preparation.close()
  // No gesture lets someone else pay a share back any more, but older refunds may hold one.
  const postgres = createRequire(new URL('../../platform/package.json', import.meta.url))('postgres')
  const sql = postgres(process.env.DATABASE_URL, { onnotice: () => {} })
  try {
    const paid = await sql`
      update ledger.movement set source_actor_id = (
        select id from ledger.actor where user_id = ${user.id} and name = 'Mamie'
      )
      where user_id = ${user.id} and happened_on = '2026-05-27'
    `
    assert.equal(paid.count, 1)
  } finally {
    await sql.end()
  }
  session = await signedInPage(environment(), user)
})

after(async () => {
  await session?.close()
  await preparationDriver().shutdown?.()
})

const plain = (text: string) => text.replace(/[\u202f\u00a0]/g, ' ')

/** What a list reads as, its groups in order, each with what it proposes. */
type Proposals = [group: string, options: string[]][]

/** Opens the correction of a movement, then the field that links it, and gives what reads its list. */
async function linking({ line, link, field }: { line: RegExp; link: string; field: string }) {
  const { page } = session
  await page.goto(`${environment().webUrl}/movements`)
  await page.getByRole('button', { name: line }).click()
  await page.getByRole('button', { name: 'Corriger', exact: true }).click()
  await page.getByRole('button', { name: link }).click()
  const box = page.getByRole('combobox', { name: field })
  const list = page.getByRole('listbox', { name: field })
  const read = async () => {
    const groups = await list
      .getByRole('group')
      .evaluateAll((found) =>
        found.map((group): [string | null, (string | null)[]] => [
          group.getAttribute('aria-label'),
          [...group.querySelectorAll('[role=option]')].map((option) => option.textContent),
        ]),
      )
    return JSON.parse(plain(JSON.stringify(groups))) as Proposals
  }
  /** Types, waits for the answer, and compares once the list shows it. */
  return async (typed: string, expected: Proposals) => {
    await box.focus()
    if (typed)
      await Promise.all([
        page.waitForResponse((r) => new URL(r.url()).searchParams.get('q') === typed),
        box.fill(typed),
      ])
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline && JSON.stringify(await read()) !== JSON.stringify(expected))
      await page.waitForTimeout(50)
    assert.deepEqual(await read(), expected, `typed "${typed}"`)
  }
}

const OF_AN_INCOME = {
  line: /^Ouvrir 01\/05\/26 · Zoé · /,
  link: 'Relier à ce qu’il rembourse ou couvre',
  field: 'Rembourse',
}
const OF_AN_EXPENSE = {
  line: /^Ouvrir 01\/05\/26 · Café Boétie · /,
  link: 'Relier un revenu déjà reçu',
  field: 'Revenu déjà reçu',
}

const CLAIMS = {
  alex: 'Alex doit 20,00 € · Le Zinc du 04/04/26',
  nora: 'Nora doit 15,00 € · Le Zinc du 04/04/26',
  bike: 'Nora doit 100,00 € · Vélo (financement)',
}
const inMay = (n: number) => `le ${String(n).padStart(2, '0')}/05/26`
const coffee = (n: number) => `Café Boétie · ${n},00 € ${inMay(n)}`
const income = (n: number) => `Zoé · ${100 + n},00 € ${inMay(n)}`
/** From one day of May back to another. */
const back = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i)

test('an income is offered the claims, the latest five expenses, and what is still paid regularly', async () => {
  const proposes = await linking(OF_AN_INCOME)
  await proposes('', [
    ['En attente', [CLAIMS.alex, CLAIMS.nora, CLAIMS.bike]],
    ['Dépenses récentes', back(21, 17).map(coffee)],
    ['Versé pour un engagement', ['Vélo (financement)', 'Salle de sport (abonnement)']],
  ])
})

test('a search finds twenty expenses of the whole history, the latest first, whatever the accents', async () => {
  const proposes = await linking(OF_AN_INCOME)
  await proposes('cafe boetie', [['Trouvés', back(21, 2).map(coffee)]])
  await proposes('86,4', [['Trouvés', ['Café Boétie · 86,40 € le 01/02/26']]])
  await proposes('zinc nora', [['En attente', [CLAIMS.nora]]])
  await proposes('velo', [
    ['En attente', [CLAIMS.bike]],
    ['Versé pour un engagement', ['Vélo (financement)']],
  ])
})

test('an expense is offered the latest five incomes, without those that already say what they are for', async () => {
  const proposes = await linking(OF_AN_EXPENSE)
  await proposes('', [['Revenus récents', back(6, 2).map(income)]])
  await proposes('zoe', [['Trouvés', back(6, 1).map(income)]])
  // They paid back a share, and gave money for a subscription.
  for (const tied of ['alex', 'nora', 'mamie']) await proposes(tied, [])
})

test('an income is named after whose share it pays back, or what it was received for, ended or not', async () => {
  const { page } = session
  await page.goto(`${environment().webUrl}/movements?type=income`)
  const lines = page.locator('[data-movement-row]')
  await lines.first().waitFor()
  const tied = (await lines.allInnerTexts()).flatMap((line) => {
    const [, from, to] = line.match(/(\S+)\s+((?:Rembourse|Versé pour) : [^\n\t]+)/) ?? []
    return to ? [`${from} | ${to}`] : []
  })
  assert.deepEqual(tied, [
    'Mamie | Versé pour : Presse',
    'Nora | Rembourse : Part de Nora · Vélo (financement)',
    'Alex | Rembourse : Part de Alex · Le Zinc du 04/04/26',
    'Mamie | Rembourse : Part de Nora · Le Zinc du 04/04/26',
  ])
})

test('the overview adds up what others still owe, on an expense or on a purchase', async () => {
  const { page } = session
  await page.goto(environment().webUrl)
  const line = page.getByRole('link', { name: /à récupérer/ })
  // 20 and 15 of the dinner, 100 of the bike.
  assert.equal(plain(await line.innerText()), '135,00 € à récupérer\n3 créances')
})
