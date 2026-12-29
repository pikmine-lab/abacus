// The SQL of the modules and of the application layer. A module names its own
// tables, each with its schema, which bears the module's name, and passes its
// values as parameters: `unsafe` sends a text as it is, and stays with the
// platform, which runs the migrations. The application layer has no SQL at all.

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
      const queries = queriesIn(file)
      for (const { line } of queries.filter(({ unsafe }) => unsafe))
        findings.push({
          code: 'unparameterized_sql',
          file,
          line,
          message:
            // biome-ignore lint/suspicious/noTemplateCurlyInString: shown as it is to be written.
            'calls unsafe, which sends its text to the database as it is. Write the query as a template, sql`select … where id = ${id}`: each value then leaves as a parameter, and the tables can be checked.',
        })
      for (const { schema, name, line } of queries.flatMap(({ tables }) => tables)) {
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
