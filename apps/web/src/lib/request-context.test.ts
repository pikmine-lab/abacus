import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const src = new URL('../', import.meta.url)

/** The names a source imports from `@abacus/core`, whatever the module. */
function coreImports(source: string): string[] {
  return [...source.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*'@abacus\/core[^']*'/g)].flatMap(
    ([, names]) => names!.split(',').map((name) => name.trim().split(/\s+/)[0]!),
  )
}

// `today` of core is the day of the server. A screen dated with it shows the
// wrong day to whoever lives in another time zone, and nothing else tells.
test('no screen takes its day from the server', () => {
  const sources = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((path) =>
    /(?<!\.test)\.tsx?$/.test(path),
  )
  const imports = sources.map((path) => ({
    path,
    names: coreImports(readFileSync(new URL(encodeURI(path), src), 'utf8')),
  }))

  assert.ok(imports.some(({ names }) => names.length > 0))
  assert.deepEqual(
    imports.filter(({ names }) => names.includes('today')).map(({ path }) => path),
    [],
  )
})
