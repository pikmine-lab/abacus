import { commitmentOf } from '@abacus/commitments'
import { add, amountOf, type CalendarDate } from '@abacus/kernel'
import { getMovements, settledMovements } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { NOTHING, read } from './cents.ts'

/**
 * What the module keeps, as its readers get it: days as calendar days, amounts
 * as texts. What an income brought and the day it did are the ledger's: they are
 * read there, and never copied here.
 *
 * The files of the module share all of this. index.ts exports what a reader and
 * the catch-up need: a share is only held by the module.
 */

/** What someone owes: a part of one expense, or of a commitment. */
export interface Share {
  id: string
  /** The expense it is owed on, null when it is owed on a commitment. */
  movementId: string | null
  commitmentId: string | null
  /**
   * On a commitment only: a part of each occurrence, in the currency of the
   * commitment, and so a rule each expense gets its own share from. Otherwise it
   * is a part of the total of a financing, in euros.
   */
  perOccurrence: boolean
  debtorActorId: string
  amount: string
  /** Written off: what is left will never come back. */
  closed: boolean
}

export interface ShareState extends Share {
  /** What came back on it, the ghost movements included. */
  refunded: string
  lastRefundedOn: CalendarDate | null
}

/** One line of the plan a share is paid back on. */
export interface PlanLine {
  dueOn: CalendarDate
  amount: string
}

/** What an income is tied to here: the share it pays back, or the commitment it was received for. One at most. */
export interface IncomeLinks {
  refundsShareId: string | null
  reservesCommitmentId: string | null
}

/** Which shares: those of these expenses, those of these commitments and those of these ids, together. */
interface Named {
  movementIds?: readonly string[]
  commitmentIds?: readonly string[]
  ids?: readonly string[]
}

function namedIn(sql: Executor, userId: string, { movementIds = [], commitmentIds = [], ids = [] }: Named) {
  return sql`
    user_id = ${userId}
    and (movement_id = any(${[...movementIds]}) or commitment_id = any(${[...commitmentIds]})
         or id = any(${[...ids]}))
  `
}

/**
 * Some shares with what came back on each, in the order they were stated. None
 * when nothing is named; what is missing or someone else's is left out. Three
 * queries at most, however many there are.
 */
export async function sharesOn(sql: Executor, userId: string, of: Named): Promise<ShareState[]> {
  const shares = await sql<Share[]>`
    select id, movement_id, commitment_id, per_occurrence, debtor_actor_id, amount, closed
    from recoveries.advance_share where ${namedIn(sql, userId, of)}
    order by created_at, id
  `
  if (shares.length === 0) return []
  const refunds = await sql<{ movementId: string; shareId: string }[]>`
    select movement_id, share_id from recoveries.refund where share_id = any(${shares.map(({ id }) => id)})
  `
  const paidBack = new Map(refunds.map(({ movementId, shareId }) => [movementId, shareId]))
  const incomes = Map.groupBy(await settledMovements(sql, userId, [...paidBack.keys()]), ({ id }) =>
    paidBack.get(id),
  )
  return shares.map((share) => {
    const back = incomes.get(share.id) ?? []
    return {
      ...share,
      refunded: amountOf(back.reduce((total, { amount }) => add(total, read(amount)), NOTHING)),
      lastRefundedOn: back.toSorted((a, b) => a.landed - b.landed).at(-1)?.happenedOn ?? null,
    }
  })
}

/**
 * The same shares, held until the transaction ends, by ascending id. Held first,
 * then read: in one query, Postgres would give what had come back on them before
 * the wait. Those of an expense or of a commitment are only complete once that
 * expense or that commitment is held too, which its gesture does before.
 */
export async function holdShares(tx: Executor, userId: string, of: Named): Promise<ShareState[]> {
  await tx`select from recoveries.advance_share where ${namedIn(tx, userId, of)} order by id for update`
  return await sharesOn(tx, userId, of)
}

/** One share, held until the transaction ends. Refuses with `claim_not_found`, in the same words for someone else's. */
export async function shareOf(tx: Executor, userId: string, id: string): Promise<ShareState> {
  const [share] = await holdShares(tx, userId, { ids: [id] })
  if (!share) throw unknown(id)
  return share
}

/** The plan of each of these shares, in the order it was stated; one without a plan, or someone else's, is left out. */
export async function plansOf(
  sql: Executor,
  userId: string,
  shareIds: readonly string[],
): Promise<Map<string, PlanLine[]>> {
  const lines = await sql<(PlanLine & { shareId: string })[]>`
    select l.share_id, l.due_on, l.amount
    from recoveries.advance_share_installment l
    join recoveries.advance_share s on s.id = l.share_id
    where s.user_id = ${userId} and s.id = any(${[...shareIds]})
    order by l.share_id, l.position
  `
  const plans = Map.groupBy(lines, ({ shareId }) => shareId)
  return new Map([...plans].map(([id, plan]) => [id, plan.map(({ dueOn, amount }) => ({ dueOn, amount }))]))
}

/**
 * Brings the links of an income to what an image that knows only the columns of
 * the movement recorded there: added, changed or taken away. Whose they are is
 * checked, and nothing else: that image held the rules when it wrote them.
 * Refuses with `movement_not_found`, `claim_not_found` and `commitment_not_found`.
 *
 * It holds nothing: whoever calls it holds the movement, then reads what it
 * carries. A link to a share keeps that share from being held by a gesture, so
 * several of them are restored by ascending share, the order a gesture holds them in.
 */
export async function restoreLinks(
  tx: Executor,
  userId: string,
  movementId: string,
  { refundsShareId, reservesCommitmentId }: IncomeLinks,
): Promise<void> {
  const [movement] = await getMovements(tx, userId, [movementId])
  if (!movement) throw new Refusal('movement_not_found', `No movement ${movementId} for this user`)
  if (refundsShareId) {
    const [share] = await sharesOn(tx, userId, { ids: [refundsShareId] })
    if (!share) throw unknown(refundsShareId)
  }
  // The account it hits is not read here, so any day gives the same answer.
  if (reservesCommitmentId) await commitmentOf(tx, userId, reservesCommitmentId, movement.happenedOn)

  if (refundsShareId)
    await tx`
      insert into recoveries.refund (movement_id, share_id) values (${movementId}, ${refundsShareId})
      on conflict (movement_id) do update set share_id = excluded.share_id
    `
  else await tx`delete from recoveries.refund where movement_id = ${movementId}`
  if (reservesCommitmentId)
    await tx`
      insert into recoveries.reserve_funding (movement_id, commitment_id)
      values (${movementId}, ${reservesCommitmentId})
      on conflict (movement_id) do update set commitment_id = excluded.commitment_id
    `
  else await tx`delete from recoveries.reserve_funding where movement_id = ${movementId}`
}

function unknown(id: string): Refusal {
  return new Refusal('claim_not_found', `No share ${id} for this user`)
}
