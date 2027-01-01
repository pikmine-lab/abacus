import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { eur, type Steps } from '@abacus/use-case-language'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * What the investment screens of the web say that no step reads alike on every
 * interface: an asset on two accounts read whole on its page, and a gain that
 * cannot be computed.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>

/** One person whose holdings all have a price, one with a holding that has none. */
let priced: Session
let unpriced: Session

async function person(seed: (arrange: Steps) => Promise<void>): Promise<Session> {
  const user = await newUser()
  const preparation = await preparationDriver().open(user)
  await seed(preparation.steps as Steps)
  await preparation.close()
  const session = await signedInPage(environment(), user)
  await session.page.setViewportSize({ width: 1500, height: 900 })
  return session
}

before(async () => {
  const opened = { opening: eur('1000.00'), openedOn: '2026-01-01' }
  priced = await person(async (arrange) => {
    await arrange.createInvestmentAccount({ name: 'PEA', ...opened })
    await arrange.createInvestmentAccount({ name: 'Assurance vie', ...opened })
    await arrange.followUnquotedAsset({ name: 'SCPI Rivage', nature: 'real_estate' })
    await arrange.setAssetPrice({ asset: 'SCPI Rivage', price: eur('250.00'), on: '2026-06-01' })
    for (const [account, type, amount, on] of [
      ['PEA', 'buy', '100.00', '2026-06-01'],
      ['PEA', 'sell', '150.00', '2026-06-03'],
      ['PEA', 'buy', '300.00', '2026-06-04'],
      ['Assurance vie', 'buy', '200.00', '2026-06-02'],
    ] as const)
      await arrange.recordOperation({
        ...{ account, type, asset: 'SCPI Rivage', quantity: '1' },
        ...{ amount: eur(amount), on },
      })
  })
  unpriced = await person(async (arrange) => {
    await arrange.createInvestmentAccount({ name: 'PEA', ...opened })
    for (const name of ['SCPI Rivage', 'Parts Startup']) {
      await arrange.followUnquotedAsset({ name, nature: 'equity' })
      await arrange.recordOperation({
        ...{ account: 'PEA', type: 'buy', asset: name, quantity: '1' },
        ...{ amount: eur('100.00'), on: '2026-06-01' },
      })
    }
    await arrange.setAssetPrice({ asset: 'SCPI Rivage', price: eur('110.00'), on: '2026-06-01' })
  })
})
after(async () => {
  for (const session of [priced, unpriced]) await session?.close()
  await preparationDriver().shutdown?.()
})

/** The lines of a figure, under its name. */
async function figure({ page }: Session, label: string): Promise<string[]> {
  const name = page
    .getByRole('main')
    .locator('p')
    .filter({ hasText: new RegExp(`^${label}$`) })
  await name.waitFor()
  const lines = await name.locator('xpath=../following-sibling::p').allInnerTexts()
  return lines.flatMap((line) => line.replace(/[\u202f\u00a0]/g, ' ').split('\n')).filter(Boolean)
}

test('the page of an asset on two accounts adds up its lines, each at the cost of its own account', async () => {
  const { page } = priced
  await page.goto(`${environment().webUrl}/investments`)
  await page.locator('a[href^="/investments/"]', { hasText: 'SCPI Rivage' }).first().click()
  await page.getByRole('heading', { level: 1, name: 'SCPI Rivage' }).waitFor()
  // The PEA sold what it had paid 100: one is left at 300 there, one at 200 on the other.
  assert.deepEqual(await figure(priced, 'Valorisation'), [
    '500€',
    'stable de plus-value latente, hors dividendes et frais',
    '2 × 250,00 €',
  ])
  assert.deepEqual(await figure(priced, 'Prix de revient'), ['500€', 'PRU 250,00 €, frais d’ordre compris'])
})

test('while a holding has no price, the gain is a dash', async () => {
  await unpriced.page.goto(`${environment().webUrl}/investments`)
  assert.deepEqual(await figure(unpriced, 'Valorisation'), [
    '910€',
    '— de plus-value latente',
    'espèces + positions cotées ; 1 sans cours',
  ])
})
