// The SQL of the modules and of the application layer. A module names its own
// tables, each with its schema, which bears the module's name. The application
// layer has no SQL at all.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { nothingToCheck, readJson, sourcesIn } from './files.mjs'
import { queriesOf } from './sql.mjs'

const APPLICATION = 'packages/application/src'

export function checkModuleSql(root) {
  const { modules } = readJson(root, 'architecture/graph.json')
  const findings = []
  const queriesIn = (file) => queriesOf(readFileSync(join(root, file), 'utf8'), file)

  let read = 0
  for (const owner of Object.keys(modules))
    for (const file of sourcesIn(root, `packages/${owner}/src`)) {
      read++
      for (const { schema, name, line } of queriesIn(file).flatMap(({ tables }) => tables)) {
        if (!schema)
          findings.push({
            code: 'unqualified_table',
            file,
            line,
            message:
              name === '$'
                ? 'a table is named by an expression, which nothing can check. Write its name in the query, with its schema.'
                : `names ${name} without its schema. Write ${owner}.${name} if ${owner} owns this table; if not, call the module that does.`,
          })
        else if (schema !== owner)
          findings.push({
            code: 'cross_module_table_access',
            file,
            line,
            message: `names ${schema}.${name}, but the SQL of ${owner} names the tables of ${owner} only. ${
              schema in modules
                ? `Read through what @abacus/${schema} exports if the graph allows it, and leave a write to the gesture, which calls ${schema} itself.`
                : 'Move the table to the schema of the module that owns it, or call that module.'
            }`,
          })
      }
    }
  if (!read) findings.push(nothingToCheck('packages'))

  const application = sourcesIn(root, APPLICATION)
  if (!application.length) findings.push(nothingToCheck(APPLICATION))
  for (const file of application)
    for (const { line } of queriesIn(file))
      findings.push({
        code: 'logic_in_application',
        file,
        line,
        message:
          'holds SQL. The application layer opens the transaction and lends it: move the query to the module that owns the table, and call that module.',
      })
  return findings
}
