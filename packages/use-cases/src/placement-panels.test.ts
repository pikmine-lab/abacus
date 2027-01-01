import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { accounts, assets, commitments, contextFor, operations, recordOperations } from '@abacus/application'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * The panels of the placements declare the fund they looked up with the gesture
 * that uses it, and never on their own; and a refusal is read in the panel,
 * which keeps what was typed.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
type Locator = ReturnType<Session['page']['locator']>

let preparation: Awaited<ReturnType<ReturnType<typeof preparationDriver>['open']>>
let arrange: Steps
let session: Session
let page: Session['page']
let context: Awaited<ReturnType<typeof contextFor>>

/** A person of its own for each test: what one of them follows is never another's. */
beforeEach(async () => {
  await close()
  const user = await newUser()
  preparation = await preparationDriver().open(user)
  arrange = preparation.steps as Steps
  await arrange.createAccount({ name: 'Compte courant', opening: eur('5000.00'), openedOn: '2026-01-01' })
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('6000.00'), openedOn: '2026-01-01' })
  await arrange.followUnquotedAsset({ name: 'Fonds Europe', nature: 'fund' })
  context = await contextFor(user.id)
  session = await signedInPage(environment(), user)
  page = session.page
})

const close = async () => {
  await session?.close()
  await preparation?.close()
}

after(async () => {
  await close()
  await preparationDriver().shutdown?.()
})

const followed = async () => (await assets(context, {})).assets.map(({ name }) => name).toSorted()

const open = (path: string) => page.goto(`${environment().webUrl}${path}`)

/** Looks a fund up in a panel, and picks the first line the market answers. */
async function lookUp(panel: Locator, query: string): Promise<void> {
  const change = panel.getByRole('button', { name: 'Changer', exact: true })
  const search = panel.locator('[cmdk-input]')
  await change.or(search).first().waitFor()
  if (await change.count()) await change.click()
  await search.fill(query)
  await panel.locator('[cmdk-item][data-value^="new:"]').first().click()
}

const fundName = (panel: Locator) => panel.getByRole('textbox', { name: 'Sous quel nom le suivre' })

async function declaringOperation(type: 'Achat' | 'Vente'): Promise<Locator> {
  await open('/investments')
  await page.getByRole('button', { name: 'Déclarer une opération' }).click()
  const panel = page.getByRole('dialog', { name: 'Opération' })
  await panel.getByRole('tab', { name: type, exact: true }).click()
  return panel
}

/** The correction of an operation of June 1st, opened from its line. */
async function correctingOperation(type: 'Achat' | 'Frais', about: string): Promise<Locator> {
  await open('/investments')
  await page.getByRole('button', { name: `Actions sur ${type} du 01/06/26`, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Corriger' }).click()
  return page.getByRole('dialog', { name: `${type} · ${about}` })
}

/** The correction of the placement, opened from its line: a link to it unfolds the placements. */
async function correctingPlacement(): Promise<Locator> {
  const from = { from: 'Compte courant', to: 'PEA', amount: eur('100.00'), firstDueOn: '2026-07-12' } as const
  await arrange.createInvestmentPlan({ label: 'Versement mensuel', asset: 'Fonds Europe', ...from })
  await open(`/investments?commitment=${(await placement()).id}`)
  await page.getByRole('button', { name: 'Actions sur Versement mensuel', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Modifier' }).click()
  return page.getByRole('dialog', { name: 'Versement mensuel' })
}

const placement = async () => {
  const [found] = (await commitments(context, {})).commitments
  assert.ok(found)
  return found
}

const save = (panel: Locator) => panel.getByRole('button', { name: 'Enregistrer' }).click()

/** What a panel says next to one of its fields, once it refused. */
const saidUnder = (field: Locator) => field.locator('xpath=ancestor::label').locator('.text-destructive')

test('a placement is corrected to a fund never followed before, which the correction declares', async () => {
  const panel = await correctingPlacement()
  await lookUp(panel, 'Amundi MSCI World')
  await fundName(panel).fill('Monde')
  await save(panel)
  await panel.waitFor({ state: 'detached' })

  assert.deepEqual(await followed(), ['Fonds Europe', 'Monde'])
  const world = (await assets(context, {})).assets.find(({ name }) => name === 'Monde')
  assert.equal((await placement()).assetId, world?.id)
})

test('a sale that is refused leaves nothing of the fund it looked up', async () => {
  const panel = await declaringOperation('Vente')
  await lookUp(panel, 'Amundi MSCI World')
  await panel.getByRole('textbox', { name: 'Quantité' }).fill('2')
  await panel.getByRole('textbox', { name: 'Montant crédité' }).fill('1000')
  await panel.getByRole('button', { name: 'Déclarer', exact: true }).click()
  await panel.locator('form .text-destructive').filter({ hasText: /\S/ }).waitFor()

  assert.deepEqual(await followed(), ['Fonds Europe'])
})

test('a fund given the name of another is refused under the choice of the fund', async () => {
  const panel = await declaringOperation('Achat')
  await lookUp(panel, 'Amundi MSCI World')
  await fundName(panel).fill('Fonds Europe')
  await panel.getByRole('textbox', { name: 'Quantité' }).fill('2')
  await panel.getByRole('textbox', { name: 'Montant débité, frais compris' }).fill('1000')
  await panel.getByRole('button', { name: 'Déclarer', exact: true }).click()

  const choice = panel.getByRole('group', { name: 'Actif', exact: true })
  await choice.getByText('Ce nom est pris, ou tu détiens déjà cet instrument sous un autre nom.').waitFor()
  assert.equal(await fundName(panel).inputValue(), 'Fonds Europe')
})

test('a fund left without a name is asked for one, in every panel that looks one up', async () => {
  const buying = await declaringOperation('Achat')
  await lookUp(buying, 'Amundi MSCI World')
  await fundName(buying).fill(' ')
  await buying.getByRole('textbox', { name: 'Quantité' }).fill('2')
  await buying.getByRole('textbox', { name: 'Montant débité, frais compris' }).fill('1000')
  await buying.getByRole('button', { name: 'Déclarer', exact: true }).click()
  await saidUnder(fundName(buying)).waitFor()

  const correcting = await correctingPlacement()
  await lookUp(correcting, 'Amundi MSCI World')
  await fundName(correcting).fill(' ')
  await save(correcting)
  await saidUnder(fundName(correcting)).waitFor()
  assert.deepEqual(await followed(), ['Fonds Europe'])
})

test('a unit price left empty is asked for where it is typed', async () => {
  const panel = await declaringOperation('Achat')
  await panel.getByRole('textbox', { name: 'Quantité' }).fill('2')
  await panel.getByRole('tab', { name: 'Prix unitaire', exact: true }).click()
  await panel.getByRole('button', { name: 'Déclarer', exact: true }).click()
  await saidUnder(panel.getByRole('textbox', { name: 'Prix payé par part' })).waitFor()
})

test('a correction that is refused keeps the quantity typed in it', async () => {
  const trade = { account: 'PEA', asset: 'Fonds Europe', on: '2026-06-01' } as const
  await arrange.recordOperation({ ...trade, type: 'buy', quantity: '10', amount: eur('1000.00') })
  await arrange.recordOperation({ ...trade, type: 'sell', quantity: '8', amount: eur('900.00') })
  const panel = await correctingOperation('Achat', 'Fonds Europe')
  const quantity = panel.getByRole('textbox', { name: 'Quantité' })
  await quantity.fill('3')
  await save(panel)
  await panel.locator('form .text-destructive').filter({ hasText: /\S/ }).waitFor()
  assert.equal(await quantity.inputValue(), '3')
})

test('a correction writes the note when it changed, and only then', async () => {
  const note = 'Droits de garde\npremier semestre'
  const [account] = (await accounts(context, {})).filter(({ name }) => name === 'PEA')
  const fee = {
    accountId: account?.id as string,
    type: 'fee',
    amount: '12.00',
    operatedOn: '2026-06-01',
  } as const
  await recordOperations(context, { operations: [{ ...fee, note }] })
  const written = async () => {
    const [found] = (await operations(context, {})).operations
    return [found?.amount.amount, found?.note]
  }
  const correct = async (field: 'Montant' | 'Note', value: string) => {
    const panel = await correctingOperation('Frais', 'frais de compte')
    await panel.getByRole('textbox', { name: field }).fill(value)
    await save(panel)
    await panel.waitFor({ state: 'detached' })
  }

  // The field shows it on one line, which is not a change of it.
  await correct('Montant', '15')
  assert.deepEqual(await written(), ['15.00', note])
  await correct('Note', 'Droits de garde')
  assert.deepEqual(await written(), ['15.00', 'Droits de garde'])
  await correct('Note', '')
  assert.deepEqual(await written(), ['15.00', null])
})

test('a fund is followed with the ISIN its search found', async () => {
  // No source of the local market knows an ISIN: the search is answered with one,
  // on a line nobody declared yet, since an instrument keeps what it was first declared with.
  const listed = { reference: 'PANEL.PA', isin: 'FR0010315770' }
  await page.route('**/api/instruments/search*', async (route) => {
    const response = await route.fetch()
    const hits = (await response.json()) as object[]
    await route.fulfill({ response, json: hits.map((hit) => ({ ...hit, ...listed })) })
  })
  await open('/investments')
  await page.getByRole('main').getByRole('button', { name: 'Suivre', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Suivre un actif' })
  await panel.locator('[cmdk-input]').fill('Amundi MSCI World')
  await panel.locator('[cmdk-item][data-value^="new:"]').first().click()
  await panel.getByRole('textbox', { name: 'Sous quel nom' }).fill('Monde')
  await panel.getByRole('button', { name: 'Suivre', exact: true }).click()
  await panel.getByText(/✓/).waitFor()

  const world = (await assets(context, {})).assets.find(({ name }) => name === 'Monde')
  assert.equal(world?.instrument?.isin, listed.isin)
})
