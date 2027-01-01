import { listOperations } from '@abacus/investments'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry, refusedWith } from '../entry.ts'
import { id } from '../fields.ts'
import { stated } from '../stated.ts'
import {
  DEFAULT_OPERATION_SORT,
  OPERATION_SORTS,
  OPERATION_TYPES,
  type OperationSortField,
} from '../vocabulary.ts'

const MAX_PAGE = 500

/**
 * Sorted by asset, a cursor holds the name its page stopped on, so it is bounded by the
 * names of the table and not by those a gesture takes today: as in `movements`, which
 * says where this comes from.
 */
const CURSOR_MAX_LENGTH = 2 ** 20

const SORT_FIELDS = Object.keys(OPERATION_SORTS) as OperationSortField[]

const operationRead = z.object({
  id: z.string(),
  accountId: z.string(),
  /** Null on a fee of the account, which is about no asset. */
  assetId: z.string().nullable(),
  type: z.enum(OPERATION_TYPES),
  /** On a purchase or a sale only, with eight decimals. */
  quantity: z.string().nullable(),
  /** What left or entered the account, always above zero: the type says which way. */
  amount: amountOutput,
  operatedOn: dayOutput,
  note: z.string().nullable(),
  /** The transfer that paid for it, when a scheduled placement recorded both. */
  movementId: z.string().nullable(),
})
export type OperationRead = z.output<typeof operationRead>

/**
 * What happened inside the investment accounts, those to come included: what every
 * filter given keeps, a hundred at a time unless told otherwise, the most recent first.
 * `next`, passed back as `after` with the same filters and the same sort, reads the
 * following page; it is null on the last one. Refuses with `bad_cursor` an `after` that
 * no page gave, or gave for another sort.
 *
 * An id that is not the person's selects nothing, as one that does not exist.
 */
export const operations = defineEntry({
  name: 'operations',
  kind: 'query',
  access: 'owner',
  input: z.object({
    accountId: id.optional(),
    assetId: id.optional(),
    sort: z.object({ field: z.enum(SORT_FIELDS), direction: z.enum(['asc', 'desc']) }).optional(),
    after: z
      .string()
      .refine(
        (value) => value.length <= CURSOR_MAX_LENGTH,
        refusedWith('bad_cursor', 'Not a place in this list'),
      )
      .meta({ maxLength: CURSOR_MAX_LENGTH })
      .optional(),
    limit: z.int().min(1).max(MAX_PAGE).optional(),
  }),
  output: z.object({ operations: z.array(operationRead), next: z.string().nullable() }),
  async run({ sql, context: { userId } }, input) {
    const { sort = DEFAULT_OPERATION_SORT, after, limit = 100, ...filters } = input
    const page = { sort, limit, ...stated({ after }) }
    const { operations, next } = await listOperations(sql, userId, stated(filters), page)
    return {
      operations: operations.map(({ amount, currency, ...operation }) => ({
        ...operation,
        amount: { amount, currency },
      })),
      next,
    }
  },
})
