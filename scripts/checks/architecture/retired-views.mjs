// The views that added up what others pay back, before @abacus/recoveries did it
// in its own code. They stay in the schema for the image that served before this
// module, which a roll back serves again. The migration of step 6 of issue #192
// drops them, and this check goes with them.
//
// Nothing else may read them, a test no more than the rest: every file under
// packages and apps is read, whatever it is, and the ones that may name a view
// are listed here one by one.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { nothingToCheck } from './files.mjs'

const RETIRED_VIEWS = [
  'commitment_reserve',
  'expense_refund',
  'financing_coverage',
  'reserve_draw',
  'reserve_release',
  'share_refund',
]

/** The tests that hold the views to what the module says, and those of the migrations they went through. */
const MAY_NAME_THEM = new Set([
  'packages/commitments/src/migration.test.ts',
  'packages/recoveries/src/migration.test.ts',
  'packages/recoveries/src/net.views.test.ts',
  'packages/recoveries/src/reading.views.test.ts',
])

/** What is installed or generated. */
const NOT_WRITTEN_HERE = new Set(['node_modules', '.next', 'coverage'])

const NAMED = new RegExp(String.raw`\b(${RETIRED_VIEWS.join('|')})\b`)

export function checkRetiredViews(root) {
  return ['packages', 'apps'].flatMap((folder) => {
    const files = filesUnder(root, folder)
    if (!files.length) return nothingToCheck(folder)
    return files
      .filter((file) => !MAY_NAME_THEM.has(file))
      .flatMap((file) =>
        readFileSync(join(root, file), 'utf8')
          .split('\n')
          .flatMap((text, index) => {
            const view = NAMED.exec(text)?.[1]
            return view ? { code: 'retired_view_read', file, line: index + 1, message: remedy(view) } : []
          }),
      )
  })
}

const remedy = (view) =>
  `names ${view}, a view kept only for the previous image and dropped after it. What came back, what a reserve holds and what is covered are read from @abacus/recoveries, or through an entry of @abacus/application.`

/** Every file under a folder, tests and drivers included, by its path from the root. */
function filesUnder(root, folder) {
  return readdirSync(join(root, folder), { withFileTypes: true })
    .flatMap((entry) => {
      const path = `${folder}/${entry.name}`
      if (entry.isDirectory()) return NOT_WRITTEN_HERE.has(entry.name) ? [] : filesUnder(root, path)
      return entry.isFile() ? path : []
    })
    .sort()
}
