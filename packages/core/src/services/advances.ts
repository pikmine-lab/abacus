import { type Commitment, commitmentsOf } from '@abacus/commitments'
import { DEFAULT_MOVEMENT_SORT, listMovements } from '@abacus/ledger'
import { type CalendarDate, decimalText } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import { db, type Executor } from '../db/client.ts'
import { installmentsOfShares, sharesOfCommitments } from '../db/datasources/advances.ts'
import { movementLinks, movementsById } from '../db/datasources/movements.ts'
import type { ShareInput, ShareProgress } from '../domain/advance.ts'
import { DomainError, throughModule } from '../domain/errors.ts'
import type { AdvanceShare, Movement, PeriodUnit, ShareInstallment, ShareState } from '../domain/types.ts'
import { currentDayOf } from './day.ts'
import { catchUpLinks, linkedIds, mirrorRecovery } from './movementLinks.ts'

/**
 * Advances: money paid for someone else, and what they owe back of it. The rules
 * and the tables are those of `@abacus/recoveries`: these are the shapes the
 * interfaces and the gestures still call it through. Each opens the transaction a
 * gesture of the module needs, brings it what only the columns of the movements
 * say (catchUpLinks), and writes those columns after it (mirrorRecovery).
 */

/** The shares as the old code gives them: with whose they are. */
const ownedBy =
  (userId: string) =>
  (share: recoveries.ShareState): ShareState => ({ ...share, userId })

/** A share of each occurrence, or of a financing's total. */
export interface CommitmentShareInput extends ShareInput {
  /** Every occurrence carries it. Always the case on a subscription; on a financing, the other way is the total. */
  perOccurrence: boolean
}

/**
 * States who owes what of a commitment, or checks what is recorded against what
 * the commitment became when nothing is stated.
 */
export async function setCommitmentSharesIn(
  tx: Executor,
  userId: string,
  commitment: Commitment,
  shares: CommitmentShareInput[] | undefined,
): Promise<void> {
  const today = await currentDayOf(userId, tx)
  const said = shares?.map((share) => ({ ...share, amount: decimalText(share.amount) }))
  if (said) await catchUpLinks(tx, userId, { commitmentIds: [commitment.id] })
  await throughModule(() => recoveries.setCommitmentShares(tx, userId, commitment, said, today))
}

/**
 * The shares an occurrence of a commitment carries once confirmed, on its
 * movement. Each is the rule's amount, in the billing currency, re-said in
 * the euros the movement holds at the rate it was converted at, so a share
 * stays the same part of what was paid.
 */
export async function occurrenceShares(
  tx: Executor,
  commitmentId: string,
  movement: Pick<Movement, 'userId' | 'amount' | 'originalAmount'>,
): Promise<ShareInput[] | undefined> {
  const shares = await recoveries.sharesOn(tx, movement.userId, { commitmentIds: [commitmentId] })
  const rules = shares.filter((share) => share.perOccurrence)
  if (rules.length === 0) return undefined
  const rate =
    movement.originalAmount === null ? 1 : Number(movement.amount) / Number(movement.originalAmount)
  return rules.map((s) => ({
    debtorActorId: s.debtorActorId,
    amount: Math.round(Number(s.amount) * rate * 100) / 100,
  }))
}

/** Checks what others pay back of each occurrence against a new price. */
export async function checkSharesAfterPrice(
  tx: Executor,
  before: Commitment,
  after: Commitment,
): Promise<void> {
  // The commitment does not say whose it is: a share on it does, and without one there is nothing to check.
  const [share] = await sharesOfCommitments(tx, [before.id])
  if (share) await throughModule(() => recoveries.checkSharesAfterPrice(tx, share.userId, before, after))
}

/** One share, with what came back on it. */
export async function getShare(userId: string, shareId: string): Promise<ShareState> {
  const [share] = await recoveries.sharesOn(db(), userId, { ids: [shareId] })
  if (!share) throw new DomainError('claim_not_found', `No share ${shareId} for this user`)
  return ownedBy(userId)(share)
}

/** Writes off what will never come back on a share: it stops being awaited, the expense stays whole. */
export async function closeShare(userId: string, shareId: string): Promise<AdvanceShare> {
  await db().begin(async (tx) => {
    await throughModule(() => recoveries.closeShare(tx, userId, shareId))
  })
  return await getShare(userId, shareId)
}

/**
 * Drops a share, by name: nobody owes it any more, or it was stated on the
 * wrong person. The refunds it had are not deleted, the money did come in:
 * they become plain incomes again, and the caller says so before asking.
 * Returns the incomes it detached.
 */
export async function removeShare(userId: string, shareId: string): Promise<string[]> {
  return await db().begin(async (tx) => {
    await catchUpLinks(tx, userId, { shareIds: [shareId] })
    const incomes = await throughModule(() => recoveries.removeShare(tx, userId, shareId))
    for (const id of incomes)
      await mirrorRecovery(tx, id, { refundsShareId: null, reservesCommitmentId: null })
    return incomes
  })
}

/** A repayment plan: generated from a count and a rhythm, or stated line by line. */
export type SchedulePlan =
  | { count: number; firstDueOn: string; periodUnit?: PeriodUnit; periodCount?: number }
  | { lines: { dueOn: string; amount: number }[] }

/**
 * When a debtor said they would pay a share back, in place of what they said
 * before; null drops the plan, and the share is then never late.
 */
export async function setShareSchedule(
  userId: string,
  shareId: string,
  plan: SchedulePlan | null,
): Promise<ShareInstallment[]> {
  return await db().begin(async (tx) => {
    await throughModule(() => recoveries.setShareSchedule(tx, userId, shareId, planSaid(plan)))
    return await installmentsOfShares(tx, [shareId])
  })
}

/** A plan as the module takes it, which checks the days and the amounts it holds. */
function planSaid(plan: SchedulePlan | null): recoveries.SchedulePlan | null {
  if (plan === null) return null
  if ('lines' in plan)
    return {
      lines: plan.lines.map(({ dueOn, amount }) => ({
        dueOn: dueOn as CalendarDate,
        amount: decimalText(amount),
      })),
    }
  return { ...plan, firstDueOn: plan.firstDueOn as CalendarDate }
}

/** A claim still awaited, with what it was advanced on and what its plan says today. */
export interface OpenClaim extends ShareProgress {
  share: ShareState
  remaining: number
  plan: ShareInstallment[]
  /** The expense it was advanced on, or the financing it is a claim on. */
  movement: Movement | null
  commitment: Commitment | null
  /** Where its refunds land: the account that paid. */
  accountId: string
}

/**
 * Every claim still awaited, one per person and per thing advanced: an
 * expense several people owe on is as many claims, each paid back and late on
 * its own. The oldest first.
 */
export async function openClaims(userId: string, on?: string): Promise<OpenClaim[]> {
  const sql = db()
  const today = await currentDayOf(userId, sql)
  const claims = await recoveries.openClaims(sql, userId, (on as CalendarDate | undefined) ?? today)
  const plans = await installmentsOfShares(
    sql,
    claims.map(({ id }) => id),
  )
  const movements = await movementsById(
    sql,
    userId,
    claims.flatMap(({ movementId }) => movementId ?? []),
  )
  return claims.map(
    ({ remaining, movement, commitment, accountId, plan: _, nextDue, late, ...share }): OpenClaim => ({
      share: ownedBy(userId)(share),
      remaining: Number(remaining),
      plan: plans.filter((line) => line.shareId === share.id),
      movement: movement && (movements.get(movement.id) ?? null),
      commitment,
      accountId,
      nextDueOn: nextDue?.dueOn ?? null,
      nextDueAmount: nextDue && Number(nextDue.amount),
      lateAmount: Number(late),
    }),
  )
}

/**
 * What a link between two movements can point at, searched: the expenses an
 * income may pay back, or the incomes an expense may be paid back by. An
 * income already paying back a share or settling an invoice says what it is,
 * and is not offered. Across the whole history, newest first: the expense a
 * refund pays back is often older than any window a screen opens on.
 */
export async function linkCandidates(
  userId: string,
  side: 'expense' | 'income',
  search?: string,
  limit = 20,
): Promise<Movement[]> {
  const sql = db()
  const unlinked = side === 'income' ? await linkedIds(sql, userId, { unlinked: true }) : null
  const filters = { kind: side, ...(search !== undefined && { search }), ...unlinked }
  const { movements } = await listMovements(sql, userId, filters, { sort: DEFAULT_MOVEMENT_SORT, limit })
  const links = await movementLinks(
    sql,
    userId,
    movements.map((m) => m.id),
  )
  const linksOf = new Map(links.map((link) => [link.id, link]))
  return movements.flatMap((movement) => {
    const own = linksOf.get(movement.id)
    return own ? { ...movement, ...own } : []
  })
}

/** The shares of commitments, for the screens and tools that state them. */
export async function commitmentShares(userId: string, commitmentIds: string[]): Promise<ShareState[]> {
  return (await recoveries.sharesOn(db(), userId, { commitmentIds })).map(ownedBy(userId))
}

/** The plans of some shares, for the screens and tools that read them. */
export async function sharePlans(shareIds: string[]): Promise<ShareInstallment[]> {
  return await installmentsOfShares(db(), shareIds)
}

/** What some shares were advanced on, for an interface naming the claim a refund pays back. */
export async function describeShares(
  userId: string,
  shareIds: string[],
): Promise<Map<string, { share: ShareState; movement: Movement | null; commitment: Commitment | null }>> {
  const sql = db()
  const shares = await recoveries.sharesOn(sql, userId, { ids: shareIds })
  const movements = await movementsById(
    sql,
    userId,
    shares.flatMap(({ movementId }) => movementId ?? []),
  )
  const commitments = await commitmentsOf(
    sql,
    userId,
    shares.flatMap(({ commitmentId }) => commitmentId ?? []),
    await currentDayOf(userId, sql),
  )
  return new Map(
    shares.map((share) => [
      share.id,
      {
        share: ownedBy(userId)(share),
        movement: movements.get(share.movementId ?? '') ?? null,
        commitment: commitments.get(share.commitmentId ?? '') ?? null,
      },
    ]),
  )
}
