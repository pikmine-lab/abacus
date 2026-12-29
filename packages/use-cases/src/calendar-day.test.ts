import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * A calendar marks a day as today, and opens on its month when its field is
 * empty. That day is the one it is for the person, in the time zone they
 * settled, never the one of the browser: its clock is a month ahead here, so
 * that nothing read from it can pass for the right day.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session

/** The day after the suite's: the person is at the far east of the calendar. */
const TODAY = '2026-06-16'

before(async () => {
  const user = await newUser()
  const { steps, close } = await preparationDriver().open(user)
  await steps.setTimeZonePreference?.('Pacific/Kiritimati')
  await close()
  session = await signedInPage(environment(), user)
  await session.page.addInitScript(() => {
    const Shifted = Date
    const MONTH = 31 * 24 * 60 * 60 * 1000
    globalThis.Date = new Proxy(Shifted, {
      construct: (target, args, newTarget) =>
        Reflect.construct(target, args.length ? args : [Shifted.now() + MONTH], newTarget),
      get: (target, key) => (key === 'now' ? () => Shifted.now() + MONTH : Reflect.get(target, key)),
    })
  })
})

after(async () => {
  await session?.close()
  await preparationDriver().shutdown?.()
})

/** Opens the panel to declare an account, whose one date field is empty. */
async function openCalendar() {
  const { page } = session
  await page.goto(`${environment().webUrl}/accounts`)
  assert.match(await page.evaluate(() => new Date().toISOString()), /^2026-07-/)
  await page.getByRole('button', { name: 'Ajouter un compte' }).click()
  const field = page
    .getByRole('dialog', { name: 'Nouveau compte' })
    .getByRole('button', { name: 'Ouvert le' })
  await field.click()
  const calendar = page.locator('[data-slot="calendar"]')
  await calendar.waitFor()
  return { field, calendar }
}

const marked = (calendar: ReturnType<Session['page']['locator']>) =>
  calendar.locator('[data-today]').evaluateAll((days) => days.map((day) => day.getAttribute('data-day')))

test('an empty date field opens on the month of the person, their day marked', async () => {
  const { calendar } = await openCalendar()
  assert.match((await calendar.textContent()) ?? '', /juin 2026/i)
  assert.deepEqual(await marked(calendar), [TODAY])
})

test('a filled date field opens on its own month, and still marks the day of the person', async () => {
  const { field, calendar } = await openCalendar()
  await calendar.locator('[data-day="2026-06-02"] button').click()
  await calendar.waitFor({ state: 'detached' })
  await field.click()
  assert.match((await calendar.textContent()) ?? '', /juin 2026/i)
  assert.deepEqual(await marked(calendar), [TODAY])
})
