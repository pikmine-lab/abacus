import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { signedInPage } from '@abacus/web/driver'
import { preparationDriver } from './drivers.ts'
import { newUser } from './environment/accounts.ts'
import { environment } from './environment/index.ts'

/**
 * A menu is still closing when the panel its item opens is already on screen.
 * On a busy machine its closing ends late, once a field of the panel is open:
 * it must not take the focus back then, which would close that field, or select
 * the text being typed, which the next key erases. Its closing animation is held
 * here, then ended at that moment, so that the late end no longer depends on the
 * machine.
 */

type Session = Awaited<ReturnType<typeof signedInPage>>
let session: Session

before(async () => {
  const user = await newUser()
  const { steps, close } = await preparationDriver().open(user)
  await steps.createAccount?.({ name: 'Compte courant', opening: { amount: '1000.00', currency: 'EUR' } })
  await steps.createCard?.({
    name: 'Carte bleue',
    account: 'Compte courant',
    expiry: '2026-08',
    debit: 'immediate',
  })
  await close()
  session = await signedInPage(environment(), user)
})

after(async () => {
  await session?.close()
  await preparationDriver().shutdown?.()
})

/** Opens the menu of the card, its closing animation held until `endClosing`. */
async function openMenu() {
  const { page } = session
  await page.goto(`${environment().webUrl}/accounts`)
  await page.addStyleTag({
    content:
      '[data-slot="dropdown-menu-content"][data-state="closed"] { animation-play-state: paused !important }',
  })
  await page.locator('summary').filter({ hasText: 'Compte courant' }).click()
  const trigger = page.getByRole('button', { name: 'Actions sur Carte bleue', exact: true })
  await trigger.click()
  const edit = page.getByRole('menuitem', { name: 'Modifier', exact: true })
  await edit.waitFor()
  const menu = page.locator('[data-slot="dropdown-menu-content"][data-state="closed"]')
  return {
    page,
    trigger,
    edit,
    panel: page.getByRole('dialog', { name: 'Carte bleue' }),
    async endClosing() {
      await menu.evaluate((node) => {
        for (const animation of node.getAnimations()) animation.finish()
      })
      await menu.waitFor({ state: 'detached' })
      // The focus is given back on a timer set as the menu goes: one set after it runs after it.
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)))
    },
  }
}

test('a menu that ends its closing late leaves open the field opened in its panel', async () => {
  const { page, edit, panel, endClosing } = await openMenu()
  await edit.click()
  await panel.getByRole('button', { name: 'Expire fin', exact: true }).click()
  const months = page.locator('[data-slot="popover-content"]')
  await months.waitFor()
  await endClosing()
  assert.equal(await months.getAttribute('data-state'), 'open')
})

test('a menu that ends its closing late leaves the text being typed in its panel', async () => {
  const { page, edit, panel, endClosing } = await openMenu()
  await edit.click()
  const name = panel.getByRole('textbox', { name: 'Nom' })
  await name.fill('')
  await page.keyboard.type('Carte per')
  await endClosing()
  await page.keyboard.type('so')
  assert.equal(await name.inputValue(), 'Carte perso')
})

test('a menu closed without choosing gives the focus back to its button', async () => {
  const { page, trigger, endClosing } = await openMenu()
  await page.keyboard.press('Escape')
  await endClosing()
  assert.equal(await trigger.and(page.locator(':focus')).count(), 1)
})
