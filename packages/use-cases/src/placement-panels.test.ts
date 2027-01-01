import assert from 'node:assert/strict'
import { after, beforeEach, test } from 'node:test'
import { assets, contextFor } from '@abacus/application'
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

const open = (path: string) => page.goto(`${environment().webUrl}${path}`)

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
