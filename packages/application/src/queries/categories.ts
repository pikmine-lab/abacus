import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry } from '../entry.ts'

export const categoryOutput = z.object({
  id: z.string(),
  name: z.string(),
  /** The group it reads in, in the words of the person. */
  groupLabel: z.string().nullable(),
})

/** Every category of the person, group by group, those without one last. */
export const categories = defineEntry({
  name: 'categories',
  kind: 'query',
  access: 'owner',
  input: z.object({}),
  output: z.array(categoryOutput),
  run: ({ sql, context }) => ledger.listCategories(sql, context.userId),
})
