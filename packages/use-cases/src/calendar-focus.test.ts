import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * A calendar or a list gives the focus back to its field on a timer set as it
 * leaves the page. On a busy machine a click on the next field lands before that
 * timer: the focus taken back then would close the calendar this click has just
 * opened. The click is made here at the very moment the first one is removed, so
 * that its place no longer depends on the machine.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
type Locator = ReturnType<Session['page']['locator']>
let session: Session

before(async () => {
  const user = await newUser()
  const { steps, close } = await preparationDriver().open(user)
  await steps.createAccount?.({ name: 'Compte courant', opening: { amount: '1000.00', currency: 'EUR' } })
  await close()
  session = await signedInPage(environment(), user)
})

after(async () => {
  await session?.close()
  await preparationDriver().shutdown?.()
})

/** Opens a panel that holds a currency and two dates. */
async function openPanel() {
  const { page } = session
  await page.goto(`${environment().webUrl}/recurring-expenses`)
  await page.getByRole('button', { name: 'Ajouter', exact: true }).click()
  // The list of currencies hides the panel from assistive technologies while it is open.
  const panel = page.getByRole('dialog', { name: 'Nouvelle dépense récurrente', includeHidden: true })
  return {
    page,
    currency: panel.getByRole('combobox', { name: 'Devise' }),
    firstDue: panel.getByRole('button', { name: 'Première échéance', includeHidden: true }),
    engagedUntil: panel.getByRole('button', { name: 'Engagé jusqu’au' }),
    popover: page.locator('[data-slot="popover-content"]'),
  }
}

/** Clicks the field as soon as no calendar nor list is left on the page. */
const clickOnceClosed = (field: Locator) =>
  field.evaluate((button) => {
    const page = button.ownerDocument
    const observer = new page.defaultView.MutationObserver(() => {
      if (page.querySelector('[data-slot="popover-content"]')) return
      observer.disconnect()
      button.click()
      // Set after the timer that gives the focus back, so it runs after it.
      setTimeout(() => button.setAttribute('data-settled', ''), 0)
    })
    observer.observe(page.body, { childList: true, subtree: true })
  })

const settled = (page: Session['page']) => page.locator('[data-settled]').waitFor()

test('a calendar that has just closed leaves open the one opened next', async () => {
  const { page, firstDue, engagedUntil, popover } = await openPanel()
  await firstDue.click()
  await clickOnceClosed(engagedUntil)
  await popover.locator('[data-day="2026-06-04"] button').click()
  await settled(page)
  assert.equal(await engagedUntil.getAttribute('data-state'), 'open')
})

test('a list of currencies that has just closed leaves open the calendar opened next', async () => {
  const { page, currency, firstDue, popover } = await openPanel()
  await currency.click()
  await clickOnceClosed(firstDue)
  await popover.getByRole('option', { name: 'USD' }).click()
  await settled(page)
  assert.equal(await firstDue.getAttribute('data-state'), 'open')
})

test('a calendar closed on a chosen day gives the focus back to its field', async () => {
  const { page, firstDue, popover } = await openPanel()
  await firstDue.click()
  await popover.locator('[data-day="2026-06-04"] button').click()
  await popover.waitFor({ state: 'detached' })
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)))
  assert.equal(await firstDue.and(page.locator(':focus')).count(), 1)
})
