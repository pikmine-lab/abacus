// The repository the tests of these checks run on: small, and clean. A test
// adds the one file that carries its defect.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const manifest = (name, dependencies = [], exports = { '.': './src/index.ts' }) => ({
  name: `@abacus/${name}`,
  exports,
  dependencies: Object.fromEntries(dependencies.map((dependency) => [dependency, '*'])),
})

export const GRAPH = {
  modules: { ledger: [], identity: [], commitments: ['ledger'], reporting: ['ledger', 'commitments'] },
  layers: {
    kernel: [],
    auth: [],
    platform: ['kernel'],
    modules: ['kernel', 'platform'],
    application: ['modules', 'platform', 'core'],
    core: ['modules', 'platform'],
    interfaces: ['application', 'auth', 'core'],
  },
}

export const LEGACY = {
  tables: { 'identity.user_preference': ['packages/core/src/db/datasources/preferences.ts'] },
  columns: [],
  schemaLogic: [],
  entries: [],
  looseTsconfigs: [],
  withoutTsconfig: [],
  interfaceAmounts: {},
}

/** The two TypeScript projects the interfaces are read with, as in the repository. */
const compilerOptions = {
  module: 'esnext',
  moduleResolution: 'bundler',
  strict: true,
  noEmit: true,
  allowImportingTsExtensions: true,
  jsx: 'preserve',
}
const packagesFrom = (root) => ({ '@abacus/*': [`${root}/packages/*/src/index.ts`] })

const CLEAN = {
  'architecture/graph.json': GRAPH,
  'architecture/legacy.json': LEGACY,
  'tsconfig.json': {
    compilerOptions: { ...compilerOptions, paths: packagesFrom('.') },
    include: ['packages/**/*.ts', 'apps/**/*.ts'],
    exclude: ['apps/web'],
  },
  'apps/web/tsconfig.json': {
    compilerOptions: { ...compilerOptions, paths: packagesFrom('../..') },
    include: ['**/*.ts', '**/*.tsx'],
  },
  'migrations/0001_init.sql':
    'create table user_preference (user_id text);\ncreate table account (id uuid);\ncreate table card (id uuid);\n',
  'migrations/0002_identity.sql':
    'create schema identity;\nalter table user_preference set schema identity;\n',
  'packages/kernel/package.json': manifest('kernel'),
  'packages/kernel/src/index.ts': 'export type Day = string\nexport const day = (raw: string): Day => raw\n',
  'packages/platform/package.json': manifest('platform', ['@abacus/kernel', 'postgres']),
  'packages/platform/src/index.ts':
    "import postgres from 'postgres'\nexport type { Day } from '@abacus/kernel'\nexport const db = () => postgres()\n",
  'packages/auth/package.json': manifest('auth', ['pg']),
  'packages/auth/src/index.ts': "import pg from 'pg'\nexport const pool = new pg.Pool()\n",
  'packages/ledger/package.json': manifest('ledger', ['@abacus/platform']),
  'packages/ledger/src/index.ts': "export { balance } from './balance.ts'\n",
  'packages/ledger/src/balance.ts': 'export const balance = 1\n',
  'packages/identity/package.json': manifest('identity', ['@abacus/kernel', '@abacus/platform'], {
    '.': './src/index.ts',
    './vocabulary': './src/vocabulary.ts',
  }),
  'packages/identity/src/index.ts': "export { read } from './preferences.ts'\n",
  'packages/identity/src/vocabulary.ts': "export const LANGUAGES = ['fr', 'en'] as const\n",
  'packages/identity/src/preferences.ts': [
    "import { day } from '@abacus/kernel'",
    "import type { Executor } from '@abacus/platform'",
    'export const read = (sql: Executor, id: string) =>',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source of a file, not a template.
    '  sql`select * from identity.user_preference where user_id = ${id} and day = ${day(id)}`',
    '',
  ].join('\n'),
  'packages/commitments/package.json': manifest('commitments', ['@abacus/ledger']),
  'packages/commitments/src/index.ts': "export { balance } from '@abacus/ledger'\n",
  'packages/application/package.json': manifest('application', [
    '@abacus/core',
    '@abacus/identity',
    '@abacus/platform',
    'zod',
  ]),
  'packages/application/src/index.ts':
    "import { read } from '@abacus/identity'\nimport { LANGUAGES } from '@abacus/identity/vocabulary'\nexport { LANGUAGES, read }\n",
  'packages/core/package.json': manifest('core', ['@abacus/identity', '@abacus/platform'], {
    './db': './src/db/client.ts',
    './services/*': './src/services/*.ts',
  }),
  'packages/core/src/db/client.ts': "export { db } from '@abacus/platform'\n",
  'packages/core/src/db/datasources/preferences.ts':
    'export const read = (tx) => tx`select * from user_preference`\n',
  'packages/core/src/services/accounts.ts': 'export const accounts = (tx) => tx`select * from account`\n',
  'packages/core/src/services/activityStatement.ts': 'export const statement = 1\n',
  'apps/web/package.json': manifest('web', ['@abacus/application', '@abacus/auth', '@abacus/core', 'next']),
  'apps/web/src/app/(app)/[id]/page.tsx':
    "import { read } from '@abacus/application'\nimport { pool } from '@abacus/auth'\nimport { accounts } from '@abacus/core/services/accounts'\nexport default () => <p>{[read, pool, accounts].length}</p>\n",
  'apps/mcp/package.json': manifest('mcp', ['@abacus/application']),
  'apps/mcp/src/main.ts': "import { read } from '@abacus/application'\nread()\n",
}

const written = []
process.on('exit', () => {
  for (const root of written) rmSync(root, { recursive: true, force: true })
})

/**
 * Writes the clean repository, with `changes` on top: a file by its path, or
 * null to leave one out. An object is written as JSON.
 */
export function fakeRepository(changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'architecture-'))
  written.push(root)
  writeFiles(root, { ...CLEAN, ...changes })
  return root
}

export function writeFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) continue
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
}

export { manifest }

/** What a check found, one short line each: enough to tell a finding from another. */
export const codes = (findings) => findings.map(({ code, file }) => `${code} ${file}`).sort()
