import assert from 'node:assert/strict'
import { after, before, type TestContext, test } from 'node:test'
import { commitments, contextFor, movements } from '@abacus/application'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What the screens say of the shares others owe: why a plan cannot be, in the
 * panel it was typed in; that a claim is already paid back, on a page that still
 * offers it; and how much a percentage comes to, which is what gets recorded.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
type Page = Session['page']
type Locator = ReturnType<Page['locator']>
let preparation: Awaited<ReturnType<ReturnType<typeof preparationDriver>['open']>>
let arrange: Steps
let session: Session
let context: Awaited<ReturnType<typeof contextFor>>

before(async () => {
  const user = await newUser()
  preparation = await preparationDriver().open(user)
  arrange = preparation.steps as Steps
  await arrange.createAccount({ name: 'Compte courant', opening: eur('5000.00'), openedOn: '2026-01-01' })
  context = await contextFor(user.id)
  session = await signedInPage(environment(), user)
})

after(async () => {
  await session?.close()
  await preparation?.close()
  await preparationDriver().shutdown?.()
})

/** An expense of 90 euros at that place, on which Alex owes that much. */
const advance = (payee: string, amount: string) =>
  arrange.declareSharedExpense({
    account: 'Compte courant',
    amount: eur('90.00'),
    payee,
    on: '2026-06-03',
    shares: [{ debtor: 'Alex', amount: eur(amount) }],
  })

/** The incomes that pay a share back, by their amount. */
const refunds = async () =>
  (await movements(context, { advances: 'refunds' })).movements.map(({ amount }) => amount.amount)

/** A screen in a tab of its own, closed with the test. */
async function openTab(t: TestContext, path: string): Promise<Page> {
  const page = await session.page.context().newPage()
  t.after(() => page.close())
  await page.goto(`${environment().webUrl}${path}`)
  return page
}

/** The menu of a claim, and the line around it. */
function claimAt(page: Page, payee: string) {
  const menu = page.getByRole('button', { name: new RegExp(`Alex · ${payee} `) })
  const line = menu.locator('xpath=ancestor::div[.//form][1]')
  return { menu, line }
}

const chooseIn = async (panel: Locator, field: string, option: string) => {
  await panel.getByRole('combobox', { name: field, exact: true }).click()
  await panel.page().getByRole('option', { name: option, exact: true }).click()
}

/** Posts in place of a field the screen fills itself what it would never put there. */
const forge = (panel: Locator, field: string, value: string) =>
  panel.locator(`[name="${field}"]`).evaluate((filled, said) => {
    const forged = filled.ownerDocument.createElement('input')
    Object.assign(forged, { type: 'hidden', name: filled.name, value: said })
    filled.form.append(forged)
    filled.removeAttribute('name')
  }, value)

const WORDS = {
  fr: {
    plan: 'Échéancier…',
    save: 'Enregistrer l’échéancier',
    adjust: 'Ajuster chaque échéance',
    second: 'Montant de l’échéance 2',
    tooLong: 'Un échéancier compte 1 600 échéances au plus.',
    amount: 'Le montant doit être supérieur à zéro et compter dix chiffres au plus avant la virgule.',
    sum: 'L’échéancier ne fait pas le montant dû.',
    day: 'Ce jour n’existe pas au calendrier.',
    rhythm: 'Un rythme va de 1 à 120 semaines, mois ou années.',
  },
  en: {
    plan: 'Repayment plan…',
    save: 'Save plan',
    adjust: 'Adjust each installment',
    second: 'Amount of installment 2',
    tooLong: 'A schedule has 1,600 installments at most.',
    amount: 'The amount must be greater than zero, with ten digits at most before the decimal point.',
    sum: 'The plan doesn’t add up to what’s owed.',
    day: 'This day is not in the calendar.',
    rhythm: 'A rhythm runs from 1 to 120 weeks, months or years.',
  },
} as const

for (const language of ['fr', 'en'] as const) {
  const words = WORDS[language]

  test(`a plan that cannot be is refused in its panel, which keeps what was typed (${language})`, async (t) => {
    const payee = `Traiteur ${language}`
    await advance(payee, '10.00')
    await arrange.setLanguagePreference(language)
    t.after(() => arrange.setLanguagePreference('fr'))
    const page = await openTab(t, '/movements')
    await claimAt(page, payee).menu.click()
    await page.getByRole('menuitem', { name: words.plan }).click()
    const panel = page.getByRole('dialog')
    const count = panel.locator('[name="installmentsTotal"]')
    const second = panel.getByRole('textbox', { name: words.second })
    /** What the form answers, once it is not what it answered before. */
    const refused = async (sentence: string) => {
      await panel.getByRole('button', { name: words.save }).click()
      await panel.locator('form > .text-destructive').getByText(sentence, { exact: true }).waitFor()
    }

    await count.fill('1601')
    await refused(words.tooLong)
    assert.equal(await count.inputValue(), '1601')

    // Ten euros in so many payments leave some of them under a cent.
    await count.fill('1600')
    await refused(words.amount)
    assert.equal(await count.inputValue(), '1600')

    await count.fill('2')
    await panel.getByRole('button', { name: words.adjust }).click()
    await second.fill('4')
    await refused(words.sum)
    assert.equal(await second.inputValue(), '4')
    await second.fill('')
    await refused(words.amount)
    assert.deepEqual([await count.inputValue(), await second.inputValue()], ['2', ''])

    // No screen offers these: what a form posts is not for the screen to vouch for.
    await count.fill('3')
    await forge(panel, 'firstDueOn', '2026-02-30')
    await refused(words.day)
    await forge(panel, 'firstDueOn', '2026-07-01')
    await forge(panel, 'period', 'month:121')
    await refused(words.rhythm)
    await forge(panel, 'firstDueOn', '9999-12-01')
    await forge(panel, 'period', 'month:1')
    await refused(words.day)
    assert.equal(await count.inputValue(), '3')

    const claims = await arrange.readOpenClaims()
    assert.deepEqual(
      claims.filter(({ expense }) => expense.counterparty === payee),
      [{ debtor: 'Alex', expense: { counterparty: payee, on: '2026-06-03' }, remaining: eur('10.00') }],
    )
  })
}

test('a refused plan keeps its rhythm and its lines, and is recorded as shown once put right', async (t) => {
  await advance('Boucher', '30.00')
  const page = await openTab(t, '/movements')
  const planning = async () => {
    await claimAt(page, 'Boucher').menu.click()
    await page.getByRole('menuitem', { name: /chéancier…$/ }).click()
    return page.getByRole('dialog', { name: 'Quand Alex rembourse' })
  }
  const panel = await planning()
  const count = panel.getByRole('textbox', { name: 'Nombre d’échéances' })
  const rhythm = panel.getByRole('combobox', { name: 'Périodicité' })
  const second = panel.getByRole('textbox', { name: 'Montant de l’échéance 2' })
  const save = panel.getByRole('button', { name: 'Enregistrer l’échéancier' })
  await chooseIn(panel, 'Périodicité', 'toutes les 2 semaines')
  await count.fill('3')
  await panel.getByRole('button', { name: 'Ajuster chaque échéance' }).click()
  await second.fill('4')
  await save.click()
  await panel.getByText(WORDS.fr.sum, { exact: true }).waitFor()
  assert.deepEqual([await rhythm.innerText(), await second.inputValue()], ['toutes les 2 semaines', '4'])

  await panel.getByRole('button', { name: 'Revenir au calcul' }).click()
  await count.fill('1601')
  await save.click()
  await panel.getByText(WORDS.fr.tooLong, { exact: true }).waitFor()
  await count.fill('3')
  await save.click()
  await panel.waitFor({ state: 'detached' })
  const lines = await (await planning()).getByRole('listitem').allInnerTexts()
  assert.deepEqual(
    lines.map((line) => line.replace(/\s+/g, ' ')),
    ['15/06/26 10,00 €', '29/06/26 10,00 €', '13/07/26 10,00 €'],
  )
})

const refusal = (page: Page) => page.locator('main [role="alert"]')

test('a claim paid back meanwhile is said to be, on the page left open, and is not paid back again', async (t) => {
  await advance('Fromager', '31.00')
  const [first, leftOpen] = [await openTab(t, '/movements'), await openTab(t, '/movements')]
  const refund = async (page: Page) => {
    const { line } = claimAt(page, 'Fromager')
    await line.getByRole('button', { name: 'Remboursé', exact: true }).click()
    await line.waitFor({ state: 'detached' })
  }
  await refund(first)
  assert.equal(await refusal(first).count(), 0)

  await refund(leftOpen)
  assert.equal(await refusal(leftOpen).innerText(), 'Cette part est déjà remboursée en entier.')
  assert.deepEqual(
    (await refunds()).filter((amount) => amount === '31.00'),
    ['31.00'],
  )
})

test('a refund clicked twice is written once, and says why the second one was not', async (t) => {
  await advance('Glacier', '32.00')
  const page = await openTab(t, '/movements')
  const { line } = claimAt(page, 'Glacier')
  await line.getByRole('button', { name: 'Remboursé', exact: true }).dblclick()

  assert.equal(await refusal(page).innerText(), 'Cette part est déjà remboursée en entier.')
  await line.waitFor({ state: 'detached' })
  assert.deepEqual(
    (await refunds()).filter((amount) => amount === '32.00'),
    ['32.00'],
  )
})

test('a refund of nothing, or on a day that is none, is refused for what it is, and its claim stays', async (t) => {
  await advance('Primeur', '33.00')
  const page = await openTab(t, '/movements')
  const { line, menu } = claimAt(page, 'Primeur')
  const amount = line.getByRole('textbox', { name: 'Montant remboursé par Alex' })
  const submit = line.getByRole('button', { name: 'Remboursé', exact: true })
  await amount.fill('0')
  await submit.click()
  await refusal(page).getByText(WORDS.fr.amount, { exact: true }).waitFor()

  await amount.fill('33')
  await menu.click()
  await page.getByRole('menuitem', { name: 'Revenu à une autre date…' }).click()
  await forge(line, 'date', '2026-06-31')
  await submit.click()
  await refusal(page).getByText(WORDS.fr.day, { exact: true }).waitFor()
  assert.ok(await line.isVisible())
  assert.ok(!(await refunds()).includes('33.00'))
})

/** Names someone who owes a part, in the first box of a panel: their share, and its percentage. */
async function owing(panel: Locator) {
  await panel.getByRole('button', { name: 'Attendre un remboursement' }).click()
  const debtor = panel.getByRole('combobox', { name: 'Qui doit ?' })
  await debtor.fill('Alex')
  await debtor.press('Tab')
  return {
    share: panel.getByRole('textbox', { name: 'Sa part (€)' }),
    percent: panel.getByRole('textbox', { name: 'ou en %' }),
  }
}

test('a share typed in percent is recorded as it is shown, exact to the cent', async (t) => {
  const page = await openTab(t, '/movements')
  await page.getByRole('button', { name: 'Déclarer', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Déclarer un mouvement' })
  await panel.getByRole('textbox', { name: 'Montant' }).fill('129,70')
  await chooseIn(panel, 'Compte débité', 'Compte courant')
  const payee = panel.getByRole('combobox', { name: 'Payé à (acteur)' })
  await payee.fill('Caviste')
  await payee.press('Tab')
  const { share, percent } = await owing(panel)
  // The first person to owe something usually owes all of it.
  assert.deepEqual([await share.inputValue(), await percent.inputValue()], ['129,7', '100'])

  // Either one left empty states nothing yet, and the other one reads 0.
  await percent.fill('')
  assert.equal(await share.inputValue(), '0')
  await share.fill('')
  assert.equal(await percent.inputValue(), '0')
  await share.fill('43,20')
  assert.equal(await percent.inputValue(), '33,3')

  // 19.455 euros, which a float holds just under.
  await percent.fill('15')
  assert.equal(await share.inputValue(), '19,46')
  await panel.getByRole('button', { name: 'Déclarer', exact: true }).click()
  await panel.getByText('✓').waitFor()
  const recorded = (await movements(context, { advances: 'open' })).movements
    .filter(({ amount }) => amount.amount === '129.70')
    .map(({ shares }) => shares.map(({ amount }) => amount.amount))
  assert.deepEqual(recorded, [['19.46']])
})

test('a percentage of an installment is one of what it is worth, before any rounding', async (t) => {
  const page = await openTab(t, '/recurring-expenses')
  await page.getByRole('button', { name: 'Ajouter', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Nouvelle dépense récurrente' })
  await panel.getByRole('tab', { name: 'Paiement en X fois' }).click()
  await panel.getByRole('textbox', { name: 'Ce qui est financé' }).fill('Lave-linge')
  const creditor = panel.getByRole('combobox', { name: 'Acteur (qui prélève)' })
  await creditor.fill('Électro Dupont')
  await creditor.press('Tab')
  await chooseIn(panel, 'Compte prélevé', 'Compte courant')
  await panel.getByRole('textbox', { name: 'Montant total' }).fill('100')
  await panel.getByRole('textbox', { name: 'Nombre d’échéances' }).fill('7')
  const { share, percent } = await owing(panel)
  // Half of 14.2857 euros: half of 14.29 would be a cent more.
  await percent.fill('50')
  assert.equal(await share.inputValue(), '7,14')
  // The same half, of the total.
  await panel.getByRole('tab', { name: 'Sur le total' }).click()
  await percent.fill('50')
  assert.equal(await share.inputValue(), '50')

  await panel.getByRole('tab', { name: 'À chaque échéance' }).click()
  await percent.fill('50')
  await panel.getByRole('button', { name: 'Créer le financement' }).click()
  await panel.getByText('✓').waitFor()
  const financing = (await commitments(context, {})).commitments.find(({ label }) => label === 'Lave-linge')
  assert.deepEqual(
    financing?.shares.map(({ amount, perOccurrence }) => [amount.amount, perOccurrence]),
    [['7.14', true]],
  )
})
