// The architecture of the repository, as architecture/ declares it:
// - graph.json: what each module and each layer may import;
// - legacy.json: what still departs from the rules while packages/core empties.
//   `tables` maps a table already moved to a module's schema to the files of
//   packages/core that still name it, `columns` lists the columns written
//   twice, `entries` the gestures and queries packages/core still serves, and
//   `looseTsconfigs` the TypeScript projects that turn a strict option off.
//
// Usage: node scripts/checks/architecture/check.mjs

import { readFileSync } from 'node:fs'

for (const name of ['graph.json', 'legacy.json']) {
  try {
    JSON.parse(readFileSync(new URL(`../../../architecture/${name}`, import.meta.url), 'utf8'))
  } catch (error) {
    console.error(`architecture_file_unreadable: architecture/${name}: ${error.message}`)
    process.exitCode = 1
  }
}
