import assert from 'node:assert/strict'
import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { codes, fakeRepository, LEGACY } from './fake-repository.mjs'
import { checkInterfaceAmounts } from './interface-amounts.mjs'

/** Entries as packages/application declares them: their type comes from the Zod schema of their output. */
const ENTRIES = `
import * as z from 'zod'
const amount = z.object({ amount: z.string(), currency: z.string() })
const entry = <O extends z.ZodType>(output: O) => async (): Promise<z.output<O>> => output.parse([])
export const accounts = entry(z.array(z.object({ name: z.string(), count: z.int(), balance: amount })))
export const statements = entry(z.array(z.object({ amount, balance: z.string() })))
export type Account = Awaited<ReturnType<typeof accounts>>[number]
`
const CORE = `
export interface Kept { amount: string; balance: string }
export const kept = async (): Promise<Kept[]> => []
`
const ZOD = fileURLToPath(new URL('../../../packages/application/node_modules/zod', import.meta.url))
const PAGE = 'apps/web/src/app/page.tsx'

function repository(changes) {
  const root = fakeRepository({
    'packages/application/src/index.ts': ENTRIES,
    'packages/core/src/index.ts': CORE,
    // The folder the link goes in.
    'packages/application/node_modules/.keep': '',
    ...changes,
  })
  symlinkSync(ZOD, join(root, 'packages/application/node_modules/zod'))
  return root
}

const page = (code) => `
import { type Account, accounts, statements } from '@abacus/application'
import { kept } from '@abacus/core'
declare const format: (value: number) => string
export async function page() {
  const rows = await accounts()
  const lines = await statements()
  const former = await kept()
  ${code}
}
`
const found = (code) => checkInterfaceAmounts(repository({ [PAGE]: page(code) }))

test('the interfaces of a clean repository pass', () => {
  assert.deepEqual(checkInterfaceAmounts(fakeRepository()), [])
})

test('a calculation on an amount an entry answered with is refused, whatever way it goes', () => {
  for (const code of [
    'return rows.reduce((sum, a) => sum + Number(a.balance.amount), 0)',
    'let total = 0\n  for (const a of rows) total += parseFloat(a.balance.amount)\n  return total',
    'return rows.map((a) => Number.parseFloat(a.balance.amount) * 2)',
    'return +rows[0]!.balance.amount - 1',
    "return Number(rows[0]!.balance['amount']) ** 2",
    "return Number(rows[0]!.balance.amount.replace('.', '')) + 1",
    'return lines.reduce((sum, l) => sum + Number(l.amount.amount) + Number(l.balance), 0)',
    'const value = Number(rows[0]?.balance.amount ?? 0)\n  return value - 1',
    'const { amount } = rows[0]!.balance\n  return Number(amount) / 3',
    'return rows.map(({ balance: { amount } }) => Number(amount) / 3)',
    'return Math.round(Math.abs(Number(rows[0]!.balance.amount))) % 2',
    'const signed = (a: Account) => (a.count ? -Number(a.balance.amount) : Number(a.balance.amount))\n  return rows.reduce((sum, a) => sum + signed(a), 0)',
    'function read(a: Account) {\n    return Number(a.balance.amount)\n  }\n  return read(rows[0]!) + 1',
    'const points = rows.map((a) => ({ value: Number(a.balance.amount) }))\n  return points.reduce((sum, { value }) => sum + value, 0)',
    'const points = rows.map((a) => ({ value: Number(a.balance.amount) }))\n  return points.reduce((sum, p) => sum + p.value, 0)',
    'return <p title={format(Number(rows[0]!.balance.amount) + 1)} />',
  ])
    assert.deepEqual(codes(found(code)), [`interface_invents_data ${PAGE}`], code)
})

test('the refusal says where the calculation is, on what, and who has to make it', () => {
  const [finding] = found('return (\n    1 +\n    Number(rows[0]!.balance.amount)\n  )')
  assert.equal(finding.line, 11)
  assert.match(finding.message, /Number\(rows\[0\]!\.balance\.amount\)/)
  assert.match(finding.message, /packages\/application/)
})

test('one calculation is one refusal, however many amounts it goes through', () => {
  const n = (index) => `Number(rows[${index}]!.balance.amount)`
  assert.equal(found(`return (${n(0)} + ${n(1)} - ${n(2)}) * 2`).length, 1)
  assert.equal(found(`return [${n(0)} + 1, ${n(1)} + 1]`).length, 2)
  assert.equal(found(`return rows.reduce((sum, a) => sum + Number(a.balance.amount), 0) - ${n(0)}`).length, 2)
})

test('an amount followed to a component, or to the MCP server, is one still', () => {
  const component = 'apps/web/src/components/row.tsx'
  const tool = 'apps/mcp/src/tools/accounts.ts'
  assert.deepEqual(
    codes(
      checkInterfaceAmounts(
        repository({
          [component]:
            "import type { Account } from '@abacus/application'\nexport const Row = ({ account }: { account: Account }) => <p>{Number(account.balance.amount) - 1}</p>\n",
          [tool]:
            "import { accounts } from '@abacus/application'\nexport const total = async () => (await accounts()).reduce((sum, a) => sum + Number(a.balance.amount), 0)\n",
        }),
      ),
    ),
    [`interface_invents_data ${tool}`, `interface_invents_data ${component}`],
  )
})

test('formatting an amount, comparing it, sorting by it and drawing it stay allowed', () => {
  for (const code of [
    'return rows.map((a) => format(Number(a.balance.amount)))',
    'return format(-Math.abs(Number(rows[0]!.balance.amount)))',
    'return Number(rows[0]!.balance.amount).toFixed(2)',
    "return '−' + rows[0]!.balance.amount + ' ' + rows[0]!.balance.currency",
    "let label = ''\n  label += rows[0]!.balance.amount\n  return label",
    'return rows.filter((a) => Number(a.balance.amount) < 0)',
    'return rows.sort((a, b) => Number(a.balance.amount) - Number(b.balance.amount))',
    'return [...rows].toSorted((a, b) => Number(a.balance.amount) - Number(b.balance.amount))',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a page, not a template.
    'return <p style={{ width: `${(Number(rows[0]!.balance.amount) / 50) * 100}%` }} />',
    'return rows.length + rows[0]!.count + 1',
  ])
    assert.deepEqual(found(code), [], code)

  const chart = 'apps/web/src/components/chart.tsx'
  const drawing = {
    [chart]:
      'export const Chart = ({ rows }: { rows: { value: number }[] }) => <svg>{rows.map((r) => r.value / 10)}</svg>\n',
    [PAGE]: `import { Chart } from '../components/chart'\n${page('return <Chart rows={rows.map((a) => ({ value: Number(a.balance.amount) }))} />')}`,
  }
  assert.deepEqual(checkInterfaceAmounts(repository(drawing)), [])
})

test('what packages/core gives, and what the person types, are not amounts of an entry', () => {
  for (const code of [
    'return former.reduce((sum, a) => sum + Number(a.balance) + Number(a.amount), 0)',
    "const typed = { amount: '12' }\n  return Number(typed.amount) * 2",
  ])
    assert.deepEqual(found(code), [], code)
})

test('a file may keep the calculations legacy.json counts for it, neither more nor fewer', () => {
  const allowing = (count, calculations) =>
    checkInterfaceAmounts(
      repository({
        'architecture/legacy.json': { ...LEGACY, interfaceAmounts: { [PAGE]: count } },
        [PAGE]: page(
          `return [${Array.from({ length: calculations }, () => 'Number(rows[0]!.balance.amount) + 1')}]`,
        ),
      }),
    )
  assert.deepEqual(allowing(2, 2), [])

  const more = allowing(1, 2)
  assert.deepEqual(codes(more), [`interface_invents_data ${PAGE}`, `interface_invents_data ${PAGE}`])
  assert.match(more[0].message, /keeps 1/)

  const fewer = allowing(2, 1)
  assert.deepEqual(codes(fewer), ['legacy_list_outdated architecture/legacy.json'])
  assert.match(fewer[0].message, /2 .* 1\b/)
  assert.deepEqual(codes(allowing(2, 0)), ['legacy_list_outdated architecture/legacy.json'])
})

test('a file that is gone does not stay in the list', () => {
  const root = repository({
    'architecture/legacy.json': { ...LEGACY, interfaceAmounts: { 'apps/web/src/gone.tsx': 1 } },
  })
  assert.deepEqual(codes(checkInterfaceAmounts(root)), ['legacy_list_outdated architecture/legacy.json'])
})

test('an interface that cannot be read with its types is refused: nothing was checked', () => {
  assert.deepEqual(codes(checkInterfaceAmounts(fakeRepository({ 'apps/mcp/src/main.ts': null }))), [
    'nothing_to_check apps/mcp',
  ])
  assert.deepEqual(
    codes(checkInterfaceAmounts(fakeRepository({ 'apps/mcp/src/main.ts': 'export const x = 1\n' }))),
    ['nothing_to_check apps/mcp'],
  )
})
