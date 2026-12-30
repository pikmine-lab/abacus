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

const { numbersOf, refusal, refused } = await import('./shared.ts')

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

test('an amount is given as the plain decimal text of what was typed, in each language', async () => {
  const typed = {
    fr: [
      ['12,50', '12.50'],
      ['1 234,5', '1234.5'],
      ['1\u202f234\u00a0567,89', '1234567.89'],
      ['0.1', '0.1'],
      ['12345678901234567,89', '12345678901234567.89'],
      ['-3', '-3'],
      [',5', '0.5'],
      ['007', '7'],
      ['1e-7', '0.0000001'],
    ],
    en: [
      ['1,234.50', '1234.50'],
      ['12.5', '12.5'],
      ['.5', '0.5'],
    ],
  }
  for (const spoken of ['fr', 'en'] as const) {
    language = spoken
    const { text, amount, optAmount } = await numbersOf(new FormData())
    assert.deepEqual([amount('amount'), optAmount('amount')], ['', undefined])
    for (const [raw, said] of typed[spoken]) assert.equal(text(raw as string), said, raw)
  }
})

test('what is not a number reaches the gesture as it was read', async () => {
  language = 'fr'
  const formData = new FormData()
  formData.set('amount', ' douze ')
  const { amount, optAmount } = await numbersOf(formData)
  assert.deepEqual([amount('amount'), optAmount('amount')], ['douze', 'douze'])
})
