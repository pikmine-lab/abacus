import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import {
  accounts,
  categories,
  changeCommitmentAccount,
  commitments,
  contextFor,
  createCard,
  createSubscription,
  editCommitment,
  financingSchedule,
} from '@abacus/application'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What the panels of a commitment write is what they show: the schedule they
 * preview, the fund a placement looks up, the fields a correction changes or
 * empties and no other, and the question a confirmation asks of an amount that
 * is not the expected one.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
type Page = Session['page']
type Locator = ReturnType<Page['locator']>
let preparation: Awaited<ReturnType<ReturnType<typeof preparationDriver>['open']>>
let arrange: Steps
let session: Session
let page: Page
let context: Awaited<ReturnType<typeof contextFor>>
let checking: string
let card: string
let leisure: string
let home: string

const KNOWN_FUNDS = ['Fonds Europe', 'Fonds Monde']

const named = (name: string) => ({ name, create: true })

before(async () => {
  const user = await newUser()
  preparation = await preparationDriver().open(user)
  arrange = preparation.steps as Steps
  await arrange.createAccount({ name: 'Compte courant', opening: eur('5000.00'), openedOn: '2026-01-01' })
  await arrange.createInvestmentAccount({ name: 'PEA' })
  await arrange.createInvestmentAccount({ name: 'Assurance vie' })
  // Known from the start: a panel opens on a fund already known, whichever test runs first.
  for (const name of KNOWN_FUNDS) await arrange.followUnquotedAsset({ name, nature: 'fund' })
  await arrange.createCategory({ name: 'Loisirs' })
  await arrange.createCategory({ name: 'Maison' })
  await arrange.createActivity({ name: 'Atelier', kind: 'business' })

  context = await contextFor(user.id)
  checking = (await accounts(context, {})).find(({ name }) => name === 'Compte courant')?.id as string
  const listed = await categories(context, {})
  leisure = listed.find((category) => category.name === 'Loisirs')?.id as string
  home = listed.find((category) => category.name === 'Maison')?.id as string
  const visa = { name: 'Visa', accountId: checking, expiryMonth: '2029-09', debitMode: 'immediate' } as const
  card = (await createCard(context, visa)).id
  session = await signedInPage(environment(), user)
  page = session.page
})

after(async () => {
  await session?.close()
  await preparation?.close()
  await preparationDriver().shutdown?.()
})

const plain = (text: string) => text.replace(/[\u202f\u00a0]/g, ' ')

const subscribe = async (label: string, more: Partial<Parameters<typeof createSubscription>[1]> = {}) => {
  const { commitment } = await createSubscription(context, {
    label,
    actor: named('Fibre et Cie'),
    accountId: checking,
    amount: '40.00',
    periodUnit: 'month',
    firstDueOn: '2026-06-05',
    ...more,
  })
  return commitment.id
}

const listed = async (label: string) => {
  const found = (await commitments(context, {})).commitments.find((commitment) => commitment.label === label)
  assert.ok(found, label)
  return found
}

const chooseIn = async (panel: Locator, field: string, option: string | RegExp) => {
  await panel.getByRole('combobox', { name: field, exact: true }).click()
  await page.getByRole('option', { name: option }).click()
}

const open = (path: string) => page.goto(`${environment().webUrl}${path}`)

const line = (id: string) => page.locator(`[data-commitment="${id}"]`)

/** The correction of a commitment, opened from its line. */
async function correcting(id: string, label: string) {
  await line(id)
    .getByRole('button', { name: `Actions sur ${label}`, exact: true })
    .click()
  await page.getByRole('menuitem', { name: 'Modifier' }).click()
  const panel = page.getByRole('dialog', { name: label })
  const choose = (field: string, option: string | RegExp) => chooseIn(panel, field, option)
  const save = async () => {
    await panel.getByRole('button', { name: 'Enregistrer' }).click()
    await panel.waitFor({ state: 'detached' })
  }
  return { panel, choose, save }
}

/** The occurrence to confirm of a commitment. */
const occurrence = (id: string) =>
  page
    .getByRole('region', { name: 'À confirmer', exact: true })
    .locator('form')
    .filter({ has: page.locator(`[name="commitmentId"][value="${id}"]`) })

test('the schedule a financing is declared with is the one its panel previewed', async () => {
  await open('/recurring-expenses')
  await page.getByRole('button', { name: 'Ajouter', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Nouvelle dépense récurrente' })
  await panel.getByRole('tab', { name: 'Paiement en X fois' }).click()
  await panel.getByRole('textbox', { name: 'Ce qui est financé' }).fill('Canapé')
  const creditor = panel.getByRole('combobox', { name: 'Acteur (qui prélève)' })
  await creditor.fill('Meubles Martin')
  await creditor.press('Tab')
  await chooseIn(panel, 'Compte prélevé', 'Compte courant')
  await panel.getByRole('textbox', { name: 'Montant total' }).fill('1000')
  await panel.getByRole('textbox', { name: 'Nombre d’échéances' }).fill('3')
  const preview = panel.getByText(/^3 échéances de/)
  assert.equal(
    plain(await preview.innerText()),
    '3 échéances de 333,33 €, la dernière de 333,34 €, du 15/06/26 au 15/08/26.',
  )

  // The same lines, one by one, before going back to the computed plan.
  await panel.getByRole('button', { name: 'Ajuster chaque échéance' }).click()
  const amounts = panel.locator('input[name="installmentAmount"]')
  const days = panel.locator('input[name="installmentDueOn"]')
  const shown = await Promise.all(
    [0, 1, 2].map(async (line) => ({
      dueOn: await days.nth(line).inputValue(),
      amount: await amounts.nth(line).inputValue(),
    })),
  )
  await panel.getByRole('button', { name: 'Revenir au calcul' }).click()
  await preview.waitFor()
  await panel.getByRole('button', { name: 'Créer le financement' }).click()
  await panel.getByText(/✓/).waitFor()

  const { installments } = await financingSchedule(context, { id: (await listed('Canapé')).id })
  assert.deepEqual(
    installments.map(({ dueOn, amount }) => ({ dueOn, amount: amount.amount })),
    shown,
  )
  assert.deepEqual(shown, [
    { dueOn: '2026-06-15', amount: '333.33' },
    { dueOn: '2026-07-15', amount: '333.33' },
    { dueOn: '2026-08-15', amount: '333.34' },
  ])
})

test('a fund looked up in the panel of a placement is followed once the placement is declared', async () => {
  const followed = async () => (await arrange.readFollowedAssets()).map(({ name }) => name).toSorted()
  await open('/investments')
  await page.getByRole('button', { name: 'Programmer un versement' }).click()
  const panel = page.getByRole('dialog', { name: 'Versement programmé' })
  const declare = async (from: string) => {
    await chooseIn(panel, 'Compte prélevé', from)
    await chooseIn(panel, 'Compte investi', 'PEA')
    await panel.getByRole('button', { name: 'Créer le versement' }).click()
  }
  await panel.getByRole('textbox', { name: 'Nom' }).fill('Versement Monde')
  await panel.getByRole('textbox', { name: 'Montant par période' }).fill('200')
  await panel.getByRole('button', { name: 'Changer', exact: true }).click()
  await panel.locator('[cmdk-input]').fill('Amundi MSCI World')
  await panel.locator('[cmdk-item][data-value^="new:"]').first().click()

  await declare('PEA')
  await panel.getByText('Un versement va d’un compte vers un autre : ces deux-là sont le même.').waitFor()
  assert.deepEqual(await followed(), KNOWN_FUNDS)

  await declare('Compte courant')
  await panel.getByText(/✓/).waitFor()
  assert.deepEqual(await followed(), ['Amundi MSCI World', ...KNOWN_FUNDS])
  assert.equal((await listed('Versement Monde')).amount.amount, '200.00')
})

test('a field emptied in a correction no longer holds anything', async () => {
  const id = await subscribe('Musique', {
    categoryId: leisure,
    cardId: card,
    engagedUntil: '2026-12-31',
    refundShares: [{ debtor: named('Alex'), amount: '10.00' }],
  })
  await arrange.correctCommitment({ commitment: 'Musique', activity: 'Atelier' })
  const before = await listed('Musique')
  assert.ok(before.activityId)
  assert.deepEqual(
    [before.categoryId, before.cardId, before.engagedUntil, before.shares.length],
    [leisure, card, '2026-12-31', 1],
  )

  await open('/recurring-expenses')
  const { panel, choose, save } = await correcting(id, 'Musique')
  await choose('Catégorie', '(aucune)')
  await choose('Activité', '(perso)')
  await choose('Payé avec', /^aucune carte/)
  await panel.getByRole('button', { name: /^Engagé jusqu’au/ }).click()
  await page
    .getByRole('button', { name: /31 décembre 2026/ })
    .last()
    .click()
  await panel.getByRole('button', { name: 'Retirer la part de Alex' }).click()
  await save()

  const after = await listed('Musique')
  assert.deepEqual([after.categoryId, after.activityId, after.cardId], [null, null, null])
  assert.deepEqual([after.engagedUntil, after.shares], [null, []])
  assert.deepEqual(
    [after.actorId, after.nextDueOn, after.amount],
    [before.actorId, before.nextDueOn, before.amount],
  )
})

test('the correction of a placement writes what it buys, where, and how often, and nothing else', async () => {
  await arrange.createInvestmentPlan({
    label: 'Versement mensuel',
    from: 'Compte courant',
    to: 'PEA',
    asset: 'Fonds Monde',
    amount: eur('100.00'),
    firstDueOn: '2026-06-12',
  })
  const before = await listed('Versement mensuel')

  // A link to it unfolds the placements.
  await open(`/investments?commitment=${before.id}`)
  const { panel, choose, save } = await correcting(before.id, 'Versement mensuel')
  await panel.getByRole('textbox', { name: 'Nom' }).fill('Versement Europe')
  await choose('Compte investi', 'Assurance vie')
  await panel.getByRole('button', { name: 'Changer', exact: true }).click()
  await panel.locator('[cmdk-item]').filter({ hasText: 'Fonds Europe' }).click()
  await choose('Périodicité', 'chaque semaine')
  await save()

  const after = await listed('Versement Europe')
  const target = (await accounts(context, {})).find(({ name }) => name === 'Assurance vie')?.id
  assert.ok(after.assetId && after.assetId !== before.assetId)
  const { monthlyEur } = after
  assert.deepEqual(after, {
    ...{ ...before, monthlyEur, label: 'Versement Europe', targetAccountId: target },
    ...{ assetId: after.assetId, periodUnit: 'week' },
  })
  await line(before.id).filter({ hasText: 'Assurance vie' }).filter({ hasText: 'Fonds Europe' }).waitFor()
})

test('a share stated with a commitment is kept as said, and changed by its correction', async () => {
  const shares = async (label: string) =>
    (await listed(label)).shares.map(({ amount, perOccurrence }) => [amount.amount, perOccurrence])
  /** Names someone who owes a part of it, in the last box of the panel. */
  const owedBy = async (panel: Locator, name: string, of: string, amount: string) => {
    await panel.getByRole('button', { name: 'Attendre un remboursement' }).click()
    await panel.getByRole('tab', { name: of }).last().click()
    const who = panel.getByRole('combobox', { name: 'Qui doit ?' }).last()
    await who.fill(name)
    await who.press('Tab')
    await panel.getByRole('textbox', { name: 'Sa part (€)' }).last().fill(amount)
  }

  await open('/recurring-expenses')
  await page.getByRole('button', { name: 'Ajouter', exact: true }).click()
  const declaring = page.getByRole('dialog', { name: 'Nouvelle dépense récurrente' })
  await declaring.getByRole('tab', { name: 'Paiement en X fois' }).click()
  await declaring.getByRole('textbox', { name: 'Ce qui est financé' }).fill('Voyage')
  await declaring.getByRole('combobox', { name: 'Acteur (qui prélève)' }).fill('Agence')
  await declaring.getByRole('combobox', { name: 'Acteur (qui prélève)' }).press('Tab')
  await chooseIn(declaring, 'Compte prélevé', 'Compte courant')
  await declaring.getByRole('textbox', { name: 'Montant total' }).fill('900')
  await declaring.getByRole('textbox', { name: 'Nombre d’échéances' }).fill('3')
  await owedBy(declaring, 'Camille', 'À chaque échéance', '50,50')
  await owedBy(declaring, 'Nora', 'Sur le total', '300')
  await declaring.getByRole('button', { name: 'Créer le financement' }).click()
  await declaring.getByText(/✓/).waitFor()
  assert.deepEqual(await shares('Voyage'), [
    ['50.50', true],
    ['300.00', false],
  ])

  // Changed alone, one share leaves the other as it was said.
  await open('/recurring-expenses')
  const { id } = await listed('Voyage')
  const { panel, save } = await correcting(id, 'Voyage')
  const partOf = (name: string) =>
    panel
      .getByRole('button', { name: `Retirer la part de ${name}`, exact: true })
      .locator('xpath=../..')
      .getByRole('textbox', { name: 'Sa part (€)' })
  assert.equal(await partOf('Camille').inputValue(), '50,5')
  assert.equal(await partOf('Nora').inputValue(), '300')
  await partOf('Camille').fill('60')
  await save()
  assert.deepEqual(await shares('Voyage'), [
    ['60.00', true],
    ['300.00', false],
  ])
})

test('a correction keeps the card of the account, and drops the one of a former account', async () => {
  const id = await subscribe('Journal', { cardId: card })
  await open('/recurring-expenses')
  const kept = await correcting(id, 'Journal')
  await kept.panel.getByRole('textbox', { name: 'Nom' }).fill('Journal du soir')
  await kept.save()
  assert.equal((await listed('Journal du soir')).cardId, card)

  await arrange.createAccount({ name: 'Compte joint', opening: eur('100.00'), openedOn: '2026-01-01' })
  const joint = (await accounts(context, {})).find(({ name }) => name === 'Compte joint')?.id as string
  await createCard(context, {
    name: 'Mastercard',
    accountId: joint,
    expiryMonth: '2029-09',
    debitMode: 'immediate',
  })
  await changeCommitmentAccount(context, { id, accountId: joint, effectiveOn: '2026-06-01' })
  assert.equal((await listed('Journal du soir')).cardId, card)

  // The panel offers the cards of the new account only, and opens on none.
  await open('/recurring-expenses')
  const { panel, save } = await correcting(id, 'Journal du soir')
  assert.match(
    await panel.getByRole('combobox', { name: 'Payé avec', exact: true }).innerText(),
    /^aucune carte/,
  )
  await save()
  assert.equal((await listed('Journal du soir')).cardId, null)
})

test('a correction writes the fields it changes, and leaves the others as they are now', async () => {
  const share = (amount: string) => [{ debtor: named('Alex'), amount, perOccurrence: true }]
  const id = await subscribe('Presse', {
    categoryId: leisure,
    engagedUntil: '2026-12-31',
    refundShares: share('10.00'),
  })
  await open('/recurring-expenses')
  const { panel, save } = await correcting(id, 'Presse')
  // Filed elsewhere while the panel is open.
  await editCommitment(context, { id, categoryId: home, periodUnit: 'year', refundShares: share('12.00') })
  await panel.getByRole('textbox', { name: 'Nom' }).fill('Presse locale')
  await save()

  const { categoryId, periodUnit, engagedUntil, shares } = await listed('Presse locale')
  assert.deepEqual(
    { categoryId, periodUnit, engagedUntil, shares: shares.map(({ amount }) => amount.amount) },
    { categoryId: home, periodUnit: 'year', engagedUntil: '2026-12-31', shares: ['12.00'] },
  )
})

test('a page refreshed behind a correction changes nothing of what it writes', async () => {
  const id = await subscribe('Cinéma')
  await open('/recurring-expenses')
  // Judged from the line, whose answer brings the page up to date once the panel is open.
  let answer = () => {}
  const opened = new Promise<void>((resolve) => {
    answer = resolve
  })
  await page.route('**/recurring-expenses*', async (route) => {
    if (route.request().method() === 'POST') await opened
    await route.continue()
  })
  await line(id).getByRole('combobox', { name: 'Jugement' }).click()
  await page.getByRole('option', { name: 'réductible', exact: true }).click()
  const { panel, save } = await correcting(id, 'Cinéma')
  await editCommitment(context, { id, cardId: card })
  answer()
  await line(id).getByText('Visa').first().waitFor({ state: 'attached' })
  await page.unroute('**/recurring-expenses*')

  await panel.getByRole('textbox', { name: 'Nom' }).fill('Cinéma du quartier')
  await save()
  assert.equal((await listed('Cinéma du quartier')).cardId, card)
})

test('an amount that is not the expected one asks whether it is the new usual one', async () => {
  const expense = await subscribe('Électricité')
  await open('/recurring-expenses')
  const amount = occurrence(expense).getByRole('textbox', { name: 'Montant réellement prélevé' })
  const question = occurrence(expense).getByRole('checkbox')
  const said = async () => {
    const text = plain(await occurrence(expense).locator('label').innerText())
    const tone = occurrence(expense).locator('label .text-good, label .text-destructive')
    return [text, (await tone.getAttribute('class')) ?? '']
  }

  assert.equal(await amount.inputValue(), '40,00')
  assert.equal(await question.count(), 0)
  await amount.fill('45,5')
  assert.equal(await question.isChecked(), false)
  assert.deepEqual(await said(), ['écart de +5,50 € : c’est le nouveau montant habituel', 'text-destructive'])
  await amount.fill('38')
  assert.deepEqual(await said(), ['écart de −2,00 € : c’est le nouveau montant habituel', 'text-good'])
  for (const expected of ['40', '']) {
    await amount.fill(expected)
    assert.equal(await question.count(), 0, `"${expected}"`)
  }

  // Left unticked, it is that month's; ticked, it is every later one's.
  await amount.fill('45')
  await occurrence(expense).getByRole('button', { name: 'Confirmer' }).click()
  await occurrence(expense).waitFor({ state: 'detached' })
  assert.equal((await listed('Électricité')).amount.amount, '40.00')

  const rising = await subscribe('Eau')
  await open('/recurring-expenses')
  await occurrence(rising).getByRole('textbox', { name: 'Montant réellement prélevé' }).fill('45')
  await occurrence(rising).getByRole('checkbox').check()
  await occurrence(rising).getByRole('button', { name: 'Confirmer' }).click()
  await occurrence(rising).waitFor({ state: 'detached' })
  assert.equal((await listed('Eau')).amount.amount, '45.00')
})

test('more than expected is good news on an income', async () => {
  const income = await subscribe('Salaire', { direction: 'incoming', amount: '2000.00' })
  await open('/recurring-income')
  await occurrence(income).getByRole('textbox', { name: 'Montant réellement reçu' }).fill('2100')
  const label = occurrence(income).locator('label')
  assert.equal(plain(await label.innerText()), 'écart de +100,00 € : c’est le nouveau montant habituel')
  assert.equal(await label.locator('.text-good').count(), 1)
})
