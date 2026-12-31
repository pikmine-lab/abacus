import type { Engaged } from '@abacus/commitments'
import {
  add,
  amountOf,
  type CalendarDate,
  compare,
  currencyOf,
  type Money,
  proportion,
  subtract,
  sum,
} from '@abacus/kernel'
import type { SettledMovement } from '@abacus/ledger'
import { inTurn, type PaidOccurrence } from './attribution.ts'
import { NOTHING, read, wholeCents } from './cents.ts'

/**
 * What came back on each expense, from rows already read: what its shares were
 * refunded, its part of what others paid back of a financing's total, and what
 * it drew from the reserve of its commitment. Every net deducts these figures
 * and no other, and only money that has moved is in them.
 *
 * Two accounts are kept side by side, one with the ghost movements and one
 * without. They are never taken from one another: a ghost income that is left
 * out leaves less to draw on, which moves every occurrence after it.
 */

/**
 * What `netFrom` counts from. It has to be whole, and nothing here can tell when
 * it is not: a part left out gives another net, without an error. Whatever
 * expense is asked for, the shares and the refunds are those of every
 * occurrence of the commitments given, since what one of them draws depends on
 * what came back on those paid before it.
 */
export interface NetInput {
  /** On an expense, or on a commitment: of each occurrence, a rule that brings nothing back itself, or of its total. */
  shares: {
    id: string
    movementId: string | null
    commitmentId: string | null
    perOccurrence: boolean
    amount: string
  }[]
  /** The incomes that pay a share back. */
  refunds: { movementId: string; shareId: string }[]
  /** The incomes that feed the reserve of a commitment. */
  fundings: { movementId: string; commitmentId: string }[]
  /** The commitments, each with all it was paid: an occurrence depends on those before it. */
  engaged: ReadonlyMap<string, Engaged>
  /**
   * Every movement named above, as one call to `settledMovements` gives them:
   * their order is the one they are served in, which two lists put end to end
   * do not keep. One that is missing counts for nothing.
   */
  movements: readonly SettledMovement[]
}

/** What came back on one expense. */
export interface Returned {
  /** Shares and reserve, the ghost movements included. */
  refunded: string
  /** The same without the ghost movements: what the analyses deduct. */
  counted: string
  /** The part its shares brought, `onTotal` included; null when none did. */
  ofShares: string | null
  /** Its part of what was paid back of a financing's total; null when nobody owes any of it. */
  onTotal: string | null
  /** The day of the last refund of its own shares. */
  lastRefundedOn: CalendarDate | null
  /** What it drew from the reserve; null when neither account drew any. */
  drawn: string | null
}

/** The money received for a commitment, the ghost movements included. */
export interface Reserve {
  received: string
  drawn: string
  remaining: string
  /** The day the commitment ended, when what remains became an income. */
  releasedOn: CalendarDate | null
}

/**
 * Of the installments of a financing, what money received covers of those paid,
 * and what waits for the next ones: nothing of the reserve once it is released.
 * `refunds` is the part of the claims on its total, null when nobody owes any.
 */
export interface Coverage {
  covered: string
  ahead: string
  refunds: { covered: string; ahead: string } | null
}

export interface Net {
  /** The expenses something came back on, and the installments of a financing whose total someone owes. */
  byMovement: Map<string, Returned>
  /** The commitments money was received for. */
  reserves: Map<string, Reserve>
  /** The financings someone owes the total of, or money was received for. */
  coverages: Map<string, Coverage>
  /** What each income of a reserve gives back once the commitment ended, those that give nothing back left out. */
  releases: { movementId: string; releasedOn: CalendarDate; released: string }[]
}

/** A figure in both accounts: with the ghost movements, and without. */
interface Both {
  all: Money
  counted: Money
}
const NEITHER: Both = { all: NOTHING, counted: NOTHING }

const both = (figure: (account: keyof Both) => Money): Both => ({
  all: figure('all'),
  counted: figure('counted'),
})
const plus = (a: Both, b: Both): Both => both((account) => add(a[account], b[account]))

const least = (a: Money, b: Money): Money => (compare(a, b) <= 0 ? a : b)
/** `a - b`, and nothing below zero. */
const beyond = (a: Money, b: Money): Money => (compare(a, b) > 0 ? subtract(a, b) : NOTHING)

interface Moved extends SettledMovement {
  value: Money
  rank: number
}
type Paid = Moved & PaidOccurrence

function received(moved: readonly Moved[]): Both {
  const total = (rows: readonly Moved[]) =>
    sum(
      rows.map(({ value }) => value),
      currencyOf(NOTHING),
    )
  return { all: total(moved), counted: total(moved.filter(({ ghost }) => !ghost)) }
}

/**
 * What the claims on the total take of each installment: the part of it that is
 * owed, as long as what came back reaches it once the installments before it
 * took theirs. `claimed` and `total` are in cents.
 *
 * Everything is compared multiplied by the total, which keeps it exact, and
 * divided once: rounding what the ones before took would move a cent.
 */
function spread(paid: readonly Paid[], claimed: number, total: number, back: Both): Map<string, Both> {
  const parts = new Map<string, Both>()
  let before = NOTHING
  for (const { id, value } of paid) {
    const owed = proportion(value, claimed, 1)
    const part = both((account) => least(owed, beyond(proportion(back[account], total, 1), before)))
    parts.set(
      id,
      both((account) => proportion(part[account], 1, total)),
    )
    before = add(before, owed)
  }
  return parts
}

/**
 * What each occurrence draws from the reserve: what its refunds leave of it, as
 * long as there is money. A financing draws on all of it, whenever it came,
 * since it is one purchase paid in parts. A subscription only draws on what had
 * arrived on the day it was paid: a top-up covers no month before it.
 */
function draw(
  paid: readonly Paid[],
  funds: readonly Moved[],
  isPurchase: boolean,
  refundedOn: (movementId: string) => Both,
): { draws: Map<string, Both>; total: Both } {
  let arrived = NEITHER
  const steps = funds.map((fund) => {
    arrived = plus(arrived, received([fund]))
    return { on: fund.happenedOn, arrived }
  })
  const draws = new Map<string, Both>()
  let total = NEITHER
  for (const { id, value, paidOn } of paid) {
    const available = isPurchase ? arrived : (steps.findLast(({ on }) => on <= paidOn)?.arrived ?? NEITHER)
    const refunded = refundedOn(id)
    const upTo = both((account) =>
      least(add(total[account], beyond(value, refunded[account])), available[account]),
    )
    const before = total
    draws.set(
      id,
      both((account) => subtract(upTo[account], before[account])),
    )
    total = upTo
  }
  return { draws, total }
}

/** What is left goes back to the latest money received, since the oldest is drawn first. `funds` are by arrival. */
function release(funds: readonly Moved[], remaining: Money, releasedOn: CalendarDate): Net['releases'] {
  const released: Net['releases'] = []
  let left = remaining
  for (const { id, value } of funds.toReversed()) {
    if (compare(left, NOTHING) <= 0) break
    const part = least(value, left)
    released.push({ movementId: id, releasedOn, released: amountOf(part) })
    left = subtract(left, part)
  }
  return released
}

/** `order` is the one money is attributed to the occurrences in: that of `inTurn`, and no other outside a test. */
export function netFrom(input: NetInput, order: typeof inTurn = inTurn): Net {
  const moved = new Map(
    input.movements.map((m, rank): [string, Moved] => [m.id, { ...m, rank, value: read(m.amount) }]),
  )
  const rowsOf = (links: readonly { movementId: string }[] = []) =>
    links.flatMap(({ movementId }) => moved.get(movementId) ?? [])
  const refundsOf = Map.groupBy(input.refunds, ({ shareId }) => shareId)
  const sharesOn = Map.groupBy(
    input.shares.filter(({ perOccurrence }) => !perOccurrence),
    ({ movementId, commitmentId }) => movementId ?? commitmentId,
  )
  const fundingsOf = Map.groupBy(input.fundings, ({ commitmentId }) => commitmentId)
  const backOn = (shares: NetInput['shares']) => shares.flatMap(({ id }) => rowsOf(refundsOf.get(id)))

  const own = new Map<string, Both & { lastOn: CalendarDate }>()
  for (const movementId of new Set(input.shares.flatMap((share) => share.movementId ?? []))) {
    const back = backOn(sharesOn.get(movementId) ?? [])
    const last = back.toSorted((a, b) => a.landed - b.landed).at(-1)
    if (last) own.set(movementId, { ...received(back), lastOn: last.happenedOn })
  }
  const onTotal = new Map<string, Both>()
  const drawn = new Map<string, Both>()
  const ofShares = (id: string) => plus(own.get(id) ?? NEITHER, onTotal.get(id) ?? NEITHER)

  const net: Net = { byMovement: new Map(), reserves: new Map(), coverages: new Map(), releases: [] }
  for (const { id, kind, totalAmount, endedOn, occurrences } of input.engaged.values()) {
    const claims = sharesOn.get(id) ?? []
    const funds = rowsOf(fundingsOf.get(id)).toSorted((a, b) => a.landed - b.landed)
    if (claims.length === 0 && funds.length === 0) continue
    const paid = order(
      occurrences.flatMap(({ movementId, position }): Paid[] => {
        const movement = moved.get(movementId)
        return movement ? [{ ...movement, movementId, position }] : []
      }),
    )

    let refunds: { covered: Money; ahead: Money } | null = null
    if (claims.length > 0 && totalAmount !== null) {
      const claimed = claims.reduce((cents, { amount }) => cents + wholeCents(read(amount)), 0)
      const back = received(backOn(claims))
      const lines = paid.filter(({ position }) => position !== null)
      let covered = NOTHING
      for (const [movementId, part] of spread(lines, claimed, wholeCents(read(totalAmount)), back)) {
        onTotal.set(movementId, part)
        covered = add(covered, part.all)
      }
      // Each part is rounded on its own: together they may pass what came back by a cent.
      refunds = { covered, ahead: beyond(back.all, covered) }
    }

    let taken = NOTHING
    let waiting = NOTHING
    if (funds.length > 0) {
      const expenses = paid.filter((occurrence) => occurrence.kind === 'expense')
      const { draws, total } = draw(expenses, funds, kind === 'financing', ofShares)
      for (const [movementId, part] of draws) drawn.set(movementId, part)
      const { all } = received(funds)
      const remaining = subtract(all, total.all)
      taken = total.all
      if (endedOn === null) waiting = remaining
      else net.releases.push(...release(funds, remaining, endedOn))
      net.reserves.set(id, {
        received: amountOf(all),
        drawn: amountOf(taken),
        remaining: amountOf(remaining),
        releasedOn: endedOn,
      })
    }

    if (kind === 'financing')
      net.coverages.set(id, {
        covered: amountOf(add(refunds?.covered ?? NOTHING, taken)),
        ahead: amountOf(add(refunds?.ahead ?? NOTHING, waiting)),
        refunds: refunds && { covered: amountOf(refunds.covered), ahead: amountOf(refunds.ahead) },
      })
  }

  for (const id of new Set([...own.keys(), ...onTotal.keys(), ...drawn.keys()])) {
    const shares = own.has(id) || onTotal.has(id) ? ofShares(id) : null
    const reserve = drawn.get(id)
    const drew = reserve && (compare(reserve.all, NOTHING) > 0 || compare(reserve.counted, NOTHING) > 0)
    if (!shares && !drew) continue
    const { all, counted } = plus(shares ?? NEITHER, reserve ?? NEITHER)
    const part = onTotal.get(id)
    net.byMovement.set(id, {
      refunded: amountOf(all),
      counted: amountOf(counted),
      ofShares: shares && amountOf(shares.all),
      onTotal: part ? amountOf(part.all) : null,
      lastRefundedOn: own.get(id)?.lastOn ?? null,
      drawn: drew ? amountOf(reserve.all) : null,
    })
  }
  return net
}
