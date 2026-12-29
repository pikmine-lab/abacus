import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { webSurface } from './surface.ts'

test('the web offers the actions of every file a page can call, and its screens', (t) => {
  const src = `${mkdtempSync(`${tmpdir()}/abacus-surface-`)}/`
  t.after(() => rmSync(src, { recursive: true }))
  const file = (path: string, content: string) => {
    mkdirSync(`${src}${path}`.replace(/\/[^/]+$/, ''), { recursive: true })
    writeFileSync(`${src}${path}`, content)
  }
  const action = (name: string) => `export async function ${name}() {}\n`
  file('lib/actions.ts', `'use server'\n\n${action('closeAction')}`)
  file(
    'lib/actions/cards.ts',
    `'use server'\n\n${action('deleteCardAction')}async function hiddenAction() {}\n`,
  )
  file('lib/actions/nested/plans.ts', `'use server'\n\n${action('planAction')}`)
  // What the action files share is not served: no page can call it.
  file('lib/actions/shared.ts', action('refuseAction'))
  file('app/(app)/cards/[cardId]/page.tsx', '')

  assert.deepEqual(webSurface(src).elements.sort(), [
    'closeAction',
    'deleteCardAction',
    'planAction',
    'screen:/cards/[cardId]',
  ])
})
