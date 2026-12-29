import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { signedInPage } from '@abacus/web/driver'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * Some places changed name, and browsers do not follow at the same pace: one
 * lists `Europe/Kiev`, another `Europe/Kyiv`, and the server saves the name its
 * own Node knows. Whichever names the browser lists, a place is found by both,
 * and the line chosen is the one marked when the list opens again.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session

before(async () => {
  session = await signedInPage(environment(), await newUser())
})

after(async () => {
  await session?.close()
})

async function openSearch() {
  const { page } = session
  await page.goto(`${environment().webUrl}/settings?part=preferences`)
  await openList()
  return {
    field: page.getByRole('combobox', { name: 'Fuseau horaire' }),
    lines: page.getByRole('listbox', { name: 'Fuseau horaire' }).getByRole('option'),
  }
}

async function openList() {
  await session.page.getByRole('button', { name: /^Fuseau horaire/ }).click()
}

/** The line the list marks as the one in use. */
const marked = () => session.page.getByRole('option').filter({ has: session.page.locator('svg') })

async function findsAndKeeps() {
  const { field, lines } = await openSearch()
  for (const [typed, place] of [
    ['Kyiv', 'Europe/Kyiv'],
    ['Kiev', 'Europe/Kyiv'],
    ['ho chi minh', 'Asia/Ho Chi Minh'],
    ['Calcutta', 'Asia/Kolkata'],
    ['Kolkata', 'Asia/Kolkata'],
  ] as const) {
    await field.fill(typed)
    assert.deepEqual(await lines.allTextContents(), [place], typed)
  }

  await lines.first().click()
  await field.waitFor({ state: 'detached' })
  const button = session.page.getByRole('button', { name: /^Fuseau horaire/ })
  assert.equal((await button.textContent())?.trim(), 'Asia/Kolkata')
  await openList()
  assert.deepEqual(await marked().allTextContents(), ['Asia/Kolkata'])
}

test('a browser that lists the former names finds a place by both, and marks the one chosen', findsAndKeeps)

test('so does a browser that lists the current names', async () => {
  await session.page.addInitScript(() => {
    const former = Intl.supportedValuesOf('timeZone')
    const current: Record<string, string> = {
      'Asia/Calcutta': 'Asia/Kolkata',
      'Asia/Saigon': 'Asia/Ho_Chi_Minh',
      'Europe/Kiev': 'Europe/Kyiv',
    }
    Intl.supportedValuesOf = () => former.map((name) => current[name] ?? name)
  })
  await findsAndKeeps()
})
