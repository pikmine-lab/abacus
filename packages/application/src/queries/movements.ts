import { ADVANCE_FILTERS, claimState, shareState } from '@abacus/core/domain/advance'
import { linkedIds, listedLinksOf } from '@abacus/core/services/movementLinks'
import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { defineEntry, refusedWith } from '../entry.ts'
import { day, id } from '../fields.ts'
import { movementOutput, shown } from '../gestures/movement.shared.ts'
import { throughLegacy } from '../legacy.ts'
import { stated } from '../stated.ts'
import {
  DEFAULT_MOVEMENT_SORT,
  MOVEMENT_KINDS,
  MOVEMENT_SORTS,
  type MovementSortField,
  READINGS,
} from '../vocabulary.ts'

/** The most a page holds, and so the most an input names of what it lists. */
const MAX_PAGE = 500

/**
 * A cursor holds the name its page stopped on, so it is bounded by the names of
 * the tables, not by those a gesture takes today: older ones have no length of
 * their own. The unique index on them stops them at some 232,000 bytes, the
 * most that compresses into one of its rows. Three times that, for the letters
 * that lose bytes in lower case, the form it indexes, and a third more for the
 * encoding come to 930,000.
 */
const CURSOR_MAX_LENGTH = 2 ** 20

const SORT_FIELDS = Object.keys(MOVEMENT_SORTS) as MovementSortField[]

const money = z.object({ amount: z.string(), currency: z.string() })

const claim = z.enum(['open', 'settled', 'written_off'])

/** A movement as the list shows it: with what came back of it, what it drew, and what it pays back. */
const listedMovement = movementOutput.extend({
  /** Who owes what of an advance, in the order they were stated; empty on anything else. */
  shares: z.array(
    z.object({
      id: z.string(),
      debtorActorId: z.string(),
      amount: money,
      refunded: money,
      state: claim,
      lastRefundedOn: z.string().nullable(),
    }),
  ),
  /** Where an advance stands across its shares. */
  claimState: claim.nullable(),
  /** On an advance only: what came back so far, zero included, and the day the last of it landed. */
  refunded: money.nullable(),
  lastRefundedOn: z.string().nullable(),
  /** On an occurrence of a commitment with a reserve: what it drew from it. */
  drawn: money.nullable(),
  /** On a refund only: the expense it pays back, or the financing. */
  refundsMovementId: z.string().nullable(),
  refundsCommitmentId: z.string().nullable(),
})

/**
 * The movements that every filter given keeps, a hundred at a time unless told
 * otherwise. `next`, passed back as `after` with the same filters and the same
 * sort, reads the following page; it is null on the last one. With `totals`,
 * what the whole selection adds up to comes too, whatever the page shows.
 *
 * No window is assumed: without `to`, the movements dated later than today
 * come too. An interface that stops at today says so.
 *
 * An id that is not the person's selects nothing, as one that does not exist.
 */
export const movements = defineEntry({
  name: 'movements',
  kind: 'query',
  access: 'owner',
  input: z.object({
    ids: z.array(id).max(MAX_PAGE).optional(),
    from: day.optional(),
    to: day.optional(),
    /** What the window selects on: the day the money moved, by default, or the month a movement is about. */
    reading: z.enum(READINGS).optional(),
    kind: z.enum(MOVEMENT_KINDS).optional(),
    accountId: id.optional(),
    actorId: id.optional(),
    /** `null`: what is left to categorise, so neither a transfer, nor a refund, nor money received for a commitment. */
    categoryId: id.nullable().optional(),
    /** `null`: what belongs to no activity, transfers included. */
    activityId: id.nullable().optional(),
    /** The occurrences of a commitment. */
    commitmentId: id.optional(),
    cardId: id.optional(),
    /** What a card statement debits. */
    statementId: id.optional(),
    /** Every word has to be found on the movement. */
    search: z
      .string()
      .max(1_000)
      .refine((value) => !value.includes('\0'), 'The null character is not a text')
      .optional(),
    /** The advanced expenses in one state of their claim, or the incomes refunding one. */
    advances: z.enum(ADVANCE_FILTERS).optional(),
    /** Paying back no share, feeding no reserve and settling no invoice. */
    unlinked: z.boolean().optional(),
    /** The incomes that pay back these shares. */
    refundsShareIds: z.array(id).max(MAX_PAGE).optional(),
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
    totals: z.boolean().optional(),
  }),
  output: z.object({
    movements: z.array(listedMovement),
    next: z.string().nullable(),
    /** In euros, the ghosts counted and in no sum. Null unless asked for. */
    totals: z.object({ count: z.int(), expense: money, income: money, transfer: money }).nullable(),
  }),
  async run({ sql, context: { userId } }, input) {
    const { activityId, commitmentId, advances, unlinked, refundsShareIds, ...rest } = input
    const { sort = DEFAULT_MOVEMENT_SORT, after, limit = 100, totals, ...ofTheLedger } = rest
    const uncategorised = ofTheLedger.categoryId === null
    const links = { activityId, commitmentId, advances, unlinked, refundsShareIds, uncategorised }
    const linked = await throughLegacy(() => linkedIds(sql, userId, stated(links)))
    const filters = { ...stated(ofTheLedger), ...linked }

    const [page, sums] = await Promise.all([
      ledger.listMovements(sql, userId, filters, { sort, limit, ...stated({ after }) }),
      totals ? ledger.selectionTotals(sql, userId, filters) : null,
    ])
    const ids = page.movements.map((movement) => movement.id)
    const linksOf = await throughLegacy(() => listedLinksOf(sql, userId, ids))
    const euros = (amount: string) => ({ amount, currency: 'EUR' })
    return {
      movements: page.movements.flatMap((movement) => {
        const own = linksOf.get(movement.id)
        // Deleted since the page was read.
        if (!own) return []
        const { shares, refunded, drawn, ...others } = own
        const inItsCurrency = (amount: string) => ({ amount, currency: movement.currency })
        return {
          ...shown(movement, others),
          ...others,
          refunded: refunded === null ? null : inItsCurrency(refunded),
          drawn: drawn === null ? null : inItsCurrency(drawn),
          claimState: claimState({ shares }),
          shares: shares.map((share) => ({
            ...share,
            amount: inItsCurrency(share.amount),
            refunded: inItsCurrency(share.refunded),
            state: shareState(share),
          })),
        }
      }),
      next: page.next,
      totals: sums && {
        count: sums.count,
        expense: euros(sums.expense),
        income: euros(sums.income),
        transfer: euros(sums.transfer),
      },
    }
  },
})
