import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'
import { name } from '../fields.ts'
import { categoryOutput } from '../queries/categories.ts'

export const createCategory = defineEntry({
  name: 'category.create',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ name, groupLabel: name.nullish() }),
  output: categoryOutput,
  run: ({ sql, context }, input) => ledger.createCategory(sql, context.userId, input),
})
