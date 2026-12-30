import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { Refusal } from '@abacus/application'
import { DomainError } from '@abacus/core/domain/errors'
import { createTranslator } from 'next-intl'
import type { Language } from '../../i18n/config.ts'

// No sentence of the catalog takes a value yet, so these tests add ones that do, under codes of their
// own, to the real catalog of each language. The language of a request comes from Next, which only
// answers inside a server: this is all that is replaced, the sentences and the days are written by the
// same next-intl and the same formatters as on screen.
const sentences = (language: Language) => ({
  errors: {
    ...JSON.parse(
      readFileSync(new URL(`../../i18n/messages/${language}/errors.json`, import.meta.url), 'utf8'),
    ),
    test_due: '{label}: {due}',
  },
})
let language: Language = 'fr'
const request = {
  getLocale: async () => language,
  getTranslations: async (namespace: 'errors') =>
    createTranslator({ locale: language, messages: sentences(language), namespace }),
}
Object.assign(globalThis, { testRequest: request })

const fake = (source: string) => ({
  url: `data:text/javascript,${encodeURIComponent(source)}`,
  shortCircuit: true,
})
const FAKES: Record<string, string> = {
  'next-intl/server': 'export const { getLocale, getTranslations } = globalThis.testRequest',
  'next/cache': 'export const revalidatePath = () => {}',
  'next/headers': 'export const headers = () => {}',
  'next/navigation': 'export const redirect = () => {}',
  '@abacus/auth': 'export const auth = {}',
}
registerHooks({
  resolve(specifier, context, next) {
    const source = FAKES[specifier]
    if (source !== undefined) return fake(source)
    if (specifier.startsWith('@/'))
      return next(new URL(`../../${specifier.slice(2)}.ts`, import.meta.url).href, context)
    return next(specifier, context)
  },
})

const { refusal, refused } = await import('./shared.ts')

/** A refusal of a module and one of `core`: the screen says both the same way. */
const raised = (code: string, values: Record<string, string>) => [
  new Refusal(code as Refusal['code'], 'for the log', values),
  new DomainError(code, 'for the log', values),
]

test('a day in the values of a refusal is written as the screens write days, in each language', async () => {
  for (const [spoken, day] of [
    ['fr', '05/03/26'],
    ['en', '03/05/26'],
  ] as const) {
    language = spoken
    for (const error of raised('test_due', { label: 'Loyer', due: '2026-03-05' }))
      assert.deepEqual(await refused(error), { code: 'test_due', message: `Loyer: ${day}` })
  }
})

test('a value that is not a day alone reaches the sentence as it is', async () => {
  language = 'fr'
  for (const due of ['avant le 2026-03-05', '2026-03', '850.00', ''])
    for (const error of raised('test_due', { label: 'Loyer', due }))
      assert.equal(await refusal(error), `Loyer: ${due}`)
})

test('a sentence that takes no value is not changed by those a refusal carries', async () => {
  for (const spoken of ['fr', 'en'] as const) {
    language = spoken
    const said = sentences(spoken).errors.duplicateName
    for (const error of raised('duplicateName', { label: 'Loyer', due: '2026-03-05' }))
      assert.equal(await refusal(error), said)
  }
})

test('a code of core with no sentence falls back to its message, whatever its values', async () => {
  const error = new DomainError('test_without_sentence', 'for the log', { due: '2026-03-05' })
  assert.deepEqual(await refused(error), { code: 'test_without_sentence', message: 'for the log' })
})
