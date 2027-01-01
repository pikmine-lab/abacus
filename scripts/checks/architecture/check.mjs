// The architecture of the repository, as architecture/ declares it:
// - graph.json: what each module and each layer may import;
// - legacy.json: what still departs from the rules while packages/core empties.
//   `tables` maps a table already moved to a module's schema to the files of
//   packages/core that still name it, `columns` lists the columns written
//   twice, `schemaLogic` the rules a module's schema still holds, compared by
//   packages/platform/src/schema-logic.test.ts, `entries` the gestures and
//   queries packages/core still serves, `looseTsconfigs` the TypeScript projects
//   that turn a strict option off, `withoutTsconfig` the packages and
//   applications that have none of their own, and `interfaceAmounts` how many
//   calculations a file of an interface still makes on the amounts of entries.
//
// Refused, each with what to do about it:
// - graph.mjs: dependency_not_in_graph, graph_cycle, ledger_depends_on_domain,
//   module_internal_imported, module_imports_legacy, logic_in_application,
//   interface_bypasses_application;
// - module-sql.mjs: cross_module_table_access, unqualified_table,
//   unparameterized_sql, logic_in_application;
// - legacy.mjs: legacy_access_not_listed, legacy_list_grew,
//   legacy_dropped_early, against the base of the pull request, or main outside
//   of one;
// - outbound.mjs: outbound_call_outside_market;
// - interface-amounts.mjs: interface_invents_data, legacy_list_outdated;
// - retired-views.mjs: retired_view_read.
//
// Usage: node scripts/checks/architecture/check.mjs [root]

import { fileURLToPath } from 'node:url'
import { readJson } from './files.mjs'
import { checkGraph } from './graph.mjs'
import { checkInterfaceAmounts } from './interface-amounts.mjs'
import { checkLegacy } from './legacy.mjs'
import { checkModuleSql } from './module-sql.mjs'
import { checkOutbound } from './outbound.mjs'
import { checkRetiredViews } from './retired-views.mjs'

const root = process.argv[2] ?? fileURLToPath(new URL('../../..', import.meta.url))

const findings = ['graph.json', 'legacy.json'].flatMap((name) => {
  const file = `architecture/${name}`
  try {
    readJson(root, file)
    return []
  } catch (error) {
    return { code: 'architecture_file_unreadable', file, message: error.message }
  }
})
if (!findings.length)
  findings.push(
    ...(await checkGraph(root)),
    ...checkModuleSql(root),
    ...checkLegacy(root, `origin/${process.env.GITHUB_BASE_REF || 'main'}`),
    ...checkOutbound(root),
    ...checkInterfaceAmounts(root),
    ...checkRetiredViews(root),
  )

for (const { code, file, line, message } of findings)
  console.error(`${code}: ${line ? `${file}:${line}` : file}: ${message}`)
if (findings.length) process.exitCode = 1
