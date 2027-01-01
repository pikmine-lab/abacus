import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { realInterfaces } from '../guards/real-interfaces.ts'
import { gestures, informations, offeringsOf } from '../inventory/index.ts'
import { serverEnvironment } from './index.ts'

/** What a clean run leaves of its servers, and what one of its cases entered. */
const LOGS = { 'web.log': '✓ Ready\n', 'mcp.log': 'listening on :1/mcp\n', 'traced.txt': 'Quillembourg\n' }

/** The suite's end, run alone on a folder of records: its exit code and what it wrote. */
function teardownOn(records: object[], coverage: string | undefined, files: Record<string, string> = LOGS) {
  const folder = mkdtempSync(`${tmpdir()}/abacus-records-`)
  writeFileSync(`${folder}/1.jsonl`, records.map((r) => `${JSON.stringify(r)}\n`).join(''))
  for (const [name, content] of Object.entries(files)) writeFileSync(`${folder}/${name}`, content)
  // Without the variable through which node:test drives its own children.
  const { NODE_TEST_CONTEXT: _, ABACUS_CASES_COVERAGE: __, ...env } = process.env
  const run = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `await (await import(${JSON.stringify(import.meta.resolve('./index.ts'))})).globalTeardown()`,
    ],
    {
      encoding: 'utf8',
      env: {
        ...env,
        ABACUS_CASES_EXERCISED: folder,
        ...(coverage ? { ABACUS_CASES_COVERAGE: coverage } : {}),
      },
    },
  )
  return { status: run.status, stderr: run.stderr, left: existsSync(folder) }
}

/** A record of everything the inventory lists and every tool, as a full run leaves it. */
async function fullRecord(): Promise<object[]> {
  const real = await realInterfaces()
  return Object.entries(real).flatMap(([driver, { tools }]) => [
    ...[...Object.values(gestures), ...Object.values(informations)].flatMap((entry) =>
      offeringsOf(entry, driver).map((offering) => {
        const [name, action] = offering.split(' · ')
        return { driver, name, ...(action ? { action } : {}) }
      }),
    ),
    ...(tools ?? []).map((name) => ({ driver, name })),
  ])
}

test('the end of a full run fails, naming what is missing, when a record lacks a tool', async () => {
  const lacking = (await fullRecord()).filter((r) => !('name' in r && r.name === 'get_balance_history'))
  const run = teardownOn(lacking, '1')
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /mcp_tool_not_covered get_balance_history/)
})

test('the end of a full run passes on a complete record', async () => {
  assert.equal(teardownOn(await fullRecord(), '1').status, 0)
})

test('the end of a run narrowed to some cases does not judge the coverage', () => {
  assert.equal(teardownOn([], undefined, { 'web.log': 'Quillembourg\n' }).status, 0)
})

test('the end of any run fails when a server logged what a case entered', () => {
  const run = teardownOn([], undefined, { ...LOGS, 'mcp.log': 'duplicate name: Quillembourg\n' })
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /personal_data_in_logs mcp, line 1, says "Quillembourg"/)
})

test('the end of a full run fails when no case said what it entered: nothing was searched', async () => {
  const { 'traced.txt': _, ...untraced } = LOGS
  const run = teardownOn(await fullRecord(), '1', untraced)
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /personal_data_in_logs/)
})

test('the end of a run takes away the folder it was noted in, whatever it found there', () => {
  for (const files of [LOGS, { ...LOGS, 'web.log': 'Quillembourg\n' }])
    assert.equal(teardownOn([], undefined, files).left, false)
})

test('a server the suite serves is cut from the outside network, as the tests are', () => {
  const env = serverEnvironment({
    databaseUrl: 'postgres://x',
    webUrl: 'http://127.0.0.1:1',
    mcpUrl: 'http://127.0.0.1:2/mcp',
  })
  const { NODE_TEST_CONTEXT: _, NODE_OPTIONS: __, ...inherited } = process.env
  const run = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "try { await fetch('http://example.com/') } catch (e) { console.log((e.cause ?? e).code) }",
    ],
    { encoding: 'utf8', env: { ...inherited, NODE_OPTIONS: env.NODE_OPTIONS } },
  )
  assert.equal(run.stdout.trim(), 'outside_network_blocked')
})
