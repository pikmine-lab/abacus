import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { type Browser, chromium } from 'playwright'
import { pulseOf } from './pulse.ts'

let browser: Browser
before(async () => {
  browser = await chromium.launch()
})
after(() => browser?.close())

test('a page that lives shows its frames, its timers and the errors it threw', async () => {
  const page = await browser.newPage()
  assert.match(await pulseOf(page, []), /^[1-9]\d* frames and [1-9]\d* timers in 500 ms, visible, no error$/)
  assert.match(await pulseOf(page, ['first', 'second\n  at a stack']), /, errors: first \| second$/)
})

test('a page that renders no frame is told from one whose script is stuck', async () => {
  const still = await browser.newPage()
  await still.evaluate(() => {
    globalThis.requestAnimationFrame = () => 0
  })
  assert.match(await pulseOf(still, []), /^0 frames and [1-9]\d* timers/)

  const stuck = await browser.newPage()
  await stuck.evaluate(() => {
    setTimeout(() => {
      for (;;);
    })
  })
  assert.equal(await pulseOf(stuck, []), 'its script did not answer within 2 s, no error')
})

test('a closed page is said unreadable, without a failure of its own', async () => {
  const page = await browser.newPage()
  await page.close()
  assert.equal(await pulseOf(page, []), 'it could not be read, no error')
})
