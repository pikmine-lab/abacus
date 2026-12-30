import * as ledger from '@abacus/ledger'
import { compact } from '@abacus/platform'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { id, name } from '../fields.ts'
import { categoryOutput } from '../queries/categories.ts'

/** Renames a category or moves it to another group: what is filed under it follows. A null group clears it. */
export const editCategory = defineEntry({
  name: 'category.edit',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ id, name: name.optional(), groupLabel: name.nullish() }),
  output: categoryOutput,
  run: ({ sql, context }, { id: categoryId, ...input }) =>
    ledger.editCategory(sql, context.userId, categoryId, compact(input) as ledger.CategoryEdit),
})
