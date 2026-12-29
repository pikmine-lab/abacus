import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { codes, fakeRepository, GRAPH, manifest } from './fake-repository.mjs'
import { checkGraph } from './graph.mjs'

const found = async (changes) => codes(await checkGraph(fakeRepository(changes)))

test('a repository that follows its graph passes', async () => {
  assert.deepEqual(await found(), [])
})

test('a module importing a module the graph gives it no arrow to is refused, whatever the import', async () => {
  for (const line of [
    "import { read } from '@abacus/identity'",
    "import type { Reading } from '@abacus/identity/vocabulary'",
    "export * from '@abacus/identity'",
    "const later = () => import('@abacus/identity')",
    "import { read } from '../../identity/src/index.ts'",
  ])
    assert.deepEqual(
      await found({ 'packages/ledger/src/balance.ts': `${line}\n` }),
      ['dependency_not_in_graph packages/ledger/src/balance.ts'],
      line,
    )
})

test('the refusal names the import and both ends of the missing arrow, and says who may add it', async () => {
  const [finding] = await checkGraph(
    fakeRepository({ 'packages/ledger/src/balance.ts': "import '@abacus/identity'\n" }),
  )
  assert.match(finding.message, /@abacus\/identity/)
  assert.match(finding.message, /ledger to identity/)
  assert.match(finding.message, /human/)
})

test('a module of the graph that is not written yet is told apart from an unknown package', async () => {
  const [finding] = await checkGraph(
    fakeRepository({ 'packages/ledger/src/balance.ts': "import '@abacus/reporting'\n" }),
  )
  assert.match(finding.message, /ledger to reporting/)
})

test('a folder of the web app named as a package is not one', async () => {
  assert.deepEqual(
    await found({ 'apps/web/src/lib/x.ts': "import '@/lib/packages/identity/x'\nimport '@/components/x'\n" }),
    [],
  )
})

test('a layer importing one it does not stand on is refused, and so is a package the graph does not know', async () => {
  assert.deepEqual(
    await found({
      'packages/kernel/src/index.ts': "import '@abacus/platform'\n",
      'packages/platform/src/index.ts': "import '@abacus/identity'\n",
      'packages/auth/src/index.ts': "import '@abacus/platform'\n",
      'packages/core/src/db/client.ts': "import '@abacus/kernel'\n",
      'packages/ledger/src/index.ts': "import '@abacus/helpers'\n",
    }),
    [
      'dependency_not_in_graph packages/auth/src/index.ts',
      'dependency_not_in_graph packages/core/src/db/client.ts',
      'dependency_not_in_graph packages/kernel/src/index.ts',
      'dependency_not_in_graph packages/ledger/src/index.ts',
      'dependency_not_in_graph packages/platform/src/index.ts',
    ],
  )
})

test('the dependencies of a package.json follow the same graph, its devDependencies do not', async () => {
  assert.deepEqual(
    await found({
      'packages/ledger/package.json': manifest('ledger', ['@abacus/identity']),
      'packages/identity/package.json': manifest('identity', ['@abacus/core'], {
        '.': './src/index.ts',
        './vocabulary': './src/vocabulary.ts',
      }),
      'packages/application/package.json': manifest('application', ['@abacus/kernel']),
      'apps/mcp/package.json': manifest('mcp', ['postgres']),
      'packages/commitments/package.json': {
        ...manifest('commitments'),
        devDependencies: { '@abacus/identity': '*' },
      },
    }),
    [
      'dependency_not_in_graph packages/ledger/package.json',
      'interface_bypasses_application apps/mcp/package.json',
      'logic_in_application packages/application/package.json',
      'module_imports_legacy packages/identity/package.json',
    ],
  )
})

test('a cycle in the graph is refused, spelled out', async () => {
  const graph = {
    ...GRAPH,
    modules: { ...GRAPH.modules, commitments: ['identity'], identity: ['reporting'] },
  }
  const findings = await checkGraph(fakeRepository({ 'architecture/graph.json': graph }))
  const cycles = findings.filter(({ code }) => code === 'graph_cycle')
  assert.equal(cycles.length, 1)
  assert.match(cycles[0].message, /identity → reporting → commitments → identity/)
})

test('a cycle between layers is refused too', async () => {
  const graph = { ...GRAPH, layers: { ...GRAPH.layers, kernel: ['platform'] } }
  assert.deepEqual(await found({ 'architecture/graph.json': graph }), ['graph_cycle architecture/graph.json'])
})

test('a ledger that depends on another module is refused', async () => {
  const graph = { ...GRAPH, modules: { ...GRAPH.modules, ledger: ['identity'] } }
  assert.deepEqual(await found({ 'architecture/graph.json': graph }), [
    'ledger_depends_on_domain architecture/graph.json',
  ])
})

test('importing a file a module does not export is refused, from a module as from the application layer', async () => {
  assert.deepEqual(
    await found({
      'packages/commitments/src/index.ts': "import '@abacus/ledger/src/balance.ts'\n",
      'packages/reporting/src/index.ts': "import '../../ledger/src/balance.ts'\n",
      'packages/application/src/index.ts': "import '@abacus/identity/preferences'\n",
    }),
    [
      'module_internal_imported packages/application/src/index.ts',
      'module_internal_imported packages/commitments/src/index.ts',
      'module_internal_imported packages/reporting/src/index.ts',
    ],
  )
})

test('a module importing packages/core is refused', async () => {
  assert.deepEqual(
    await found({ 'packages/ledger/src/balance.ts': "import '@abacus/core/services/accounts'\n" }),
    ['module_imports_legacy packages/ledger/src/balance.ts'],
  )
})

test('reporting may read the activity in packages/core, and nothing else there', async () => {
  const reporting = {
    'packages/reporting/package.json': manifest('reporting', ['@abacus/core']),
    'packages/reporting/src/index.ts': "import '@abacus/core/services/activityStatement'\n",
  }
  assert.deepEqual(await found(reporting), [])
  assert.deepEqual(
    await found({
      ...reporting,
      'packages/reporting/src/more.ts': "import '@abacus/core/services/accounts'\n",
    }),
    ['module_imports_legacy packages/reporting/src/more.ts'],
  )
  assert.deepEqual(
    await found({ 'packages/ledger/src/balance.ts': "import '@abacus/core/services/activityStatement'\n" }),
    ['module_imports_legacy packages/ledger/src/balance.ts'],
  )
})

test('an interface importing a module, the kernel, the platform or the database is refused', async () => {
  for (const specifier of [
    '@abacus/identity',
    '@abacus/kernel',
    '@abacus/platform',
    '@abacus/core/db',
    '../../../packages/core/src/db/client.ts',
    '@/../../../packages/identity/src/index.ts',
    'postgres',
    'pg',
  ])
    assert.deepEqual(
      await found({
        'apps/web/src/lib/x.ts': `import '${specifier}'\n`,
        'apps/mcp/src/x.ts': `import type { X } from '${specifier}'\n`,
      }),
      [
        'interface_bypasses_application apps/mcp/src/x.ts',
        'interface_bypasses_application apps/web/src/lib/x.ts',
      ],
      specifier,
    )
})

test('the application layer importing the kernel or a database driver is refused, even for a type', async () => {
  for (const line of ["import type { Day } from '@abacus/kernel'", "import postgres from 'postgres'"])
    assert.deepEqual(
      await found({ 'packages/application/src/index.ts': `${line}\n` }),
      ['logic_in_application packages/application/src/index.ts'],
      line,
    )
})

test('test files, test folders and drivers are left out', async () => {
  const forbidden = "import '@abacus/core/db'\nimport '@abacus/kernel'\n"
  assert.deepEqual(
    await found({
      'apps/web/src/lib/x.test.ts': forbidden,
      'apps/mcp/driver/index.ts': forbidden,
      'packages/ledger/src/balance.test.ts': forbidden,
      'packages/core/test/helpers.ts': forbidden,
    }),
    [],
  )
})

test('an import resolves the same through the links pnpm makes', async () => {
  const root = fakeRepository({ 'packages/commitments/src/index.ts': "import '@abacus/identity'\n" })
  const scope = join(root, 'packages/commitments/node_modules/@abacus')
  mkdirSync(scope, { recursive: true })
  symlinkSync('../../../identity', join(scope, 'identity'))
  assert.deepEqual(codes(await checkGraph(root)), [
    'dependency_not_in_graph packages/commitments/src/index.ts',
  ])
})

test('a layer without a single file to read is refused: the check would be looking elsewhere', async () => {
  assert.deepEqual(
    await found({ 'apps/web/src/app/(app)/[id]/page.tsx': null, 'apps/mcp/src/main.ts': null }),
    ['nothing_to_check apps'],
  )
  assert.deepEqual(await found({ 'packages/kernel/src/index.ts': null }), [
    'nothing_to_check packages/kernel',
  ])
})
