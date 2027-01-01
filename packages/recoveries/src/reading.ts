import { commitmentIdsOf, commitmentsPaidBy, occurrencesOf } from '@abacus/commitments'
import { getMovements, settledMovements } from '@abacus/ledger'
import type { Executor } from '@abacus/platform'
import { type Net, type NetInput, netFrom } from './net.ts'
import { type IncomeLinks, type ShareState, sharesOn } from './rows.ts'

/**
 * What each expense really costs, and what a movement is tied to here. Nothing is
 * held: a gesture that writes from what it reads holds the rows itself.
 */

/** The expenses and the commitments a net is asked for. */
interface Among {
  movementIds?: readonly string[]
  commitmentIds?: readonly string[]
}

type StoredShare = NetInput['shares'][number] & { paidBackBy: string[] }

/**
 * What came back on the expenses of a person: on all of them, or on those named
 * and those of the commitments named. What is missing or someone else's is left
 * out. Six queries at most, however many rows there are.
 *
 * A commitment is always read whole, even for one of its occurrences: what that
 * one draws depends on what came back on those paid before it. So the net also
 * says what the other ones got, the same as when they are asked for. What a
 * reserve gives back once its commitment ended is asked for by the commitment:
 * an income named alone gives nothing.
 */
export async function netOf(sql: Executor, userId: string, among?: Among): Promise<Net> {
  const engaged = await occurrencesOf(sql, userId, await commitmentsAmong(sql, userId, among))
  const occurrences = [...engaged.values()].flatMap((commitment) => commitment.occurrences)
  const owedOn = among && [...(among.movementIds ?? []), ...occurrences.map(({ movementId }) => movementId)]
  const stored = await sql<StoredShare[]>`
    select s.id, s.movement_id, s.commitment_id, s.per_occurrence, s.amount,
           array(select r.movement_id from recoveries.refund r where r.share_id = s.id) as paid_back_by
    from recoveries.advance_share s
    where s.user_id = ${userId}
      ${owedOn ? sql`and (s.movement_id = any(${owedOn}) or s.commitment_id = any(${[...engaged.keys()]}))` : sql``}
  `
  const shares = stored.map(({ paidBackBy, ...share }) => share)
  const refunds = stored.flatMap(({ id, paidBackBy }) =>
    paidBackBy.map((movementId) => ({ movementId, shareId: id })),
  )
  const fundings = await sql<NetInput['fundings']>`
    select movement_id, commitment_id from recoveries.reserve_funding
    where commitment_id = any(${[...engaged.keys()]})
  `
  // In one call: the order the movements are given in is the one they are served in.
  const movements = await settledMovements(
    sql,
    userId,
    [...occurrences, ...refunds, ...fundings].map(({ movementId }) => movementId),
  )
  return netFrom({ shares, refunds, fundings, engaged, movements })
}

async function commitmentsAmong(sql: Executor, userId: string, among: Among | undefined): Promise<string[]> {
  if (!among) return await commitmentIdsOf(sql, userId)
  const { movementIds = [], commitmentIds = [] } = among
  const paid = movementIds.length > 0 ? await commitmentsPaidBy(sql, userId, movementIds) : new Map()
  return [...new Set([...commitmentIds, ...paid.values()])]
}

/** What a movement is tied to here: as an income, what it pays back or was received for; as an expense, who owes what of it. */
export interface RecoveryLinks extends IncomeLinks {
  /** On a refund only: the expense it pays back, or the financing whose total it does. */
  refundsMovementId: string | null
  refundsCommitmentId: string | null
  /** In the order they were stated. */
  shares: ShareState[]
}

/**
 * The links of these movements, by movement. One that is tied to nothing here is
 * left out, as is what is missing or someone else's. Six queries at most,
 * however many there are.
 */
export async function linksOf(
  sql: Executor,
  userId: string,
  movementIds: readonly string[],
): Promise<Map<string, RecoveryLinks>> {
  // An income received for a commitment does not say whose it is: the ledger does.
  const own = (await getMovements(sql, userId, movementIds)).map(({ id }) => id)
  const refunds = await sql<Omit<RecoveryLinks, 'reservesCommitmentId' | 'shares'>[] & { id: string }[]>`
    select r.movement_id as id, s.id as refunds_share_id, s.movement_id as refunds_movement_id,
           s.commitment_id as refunds_commitment_id
    from recoveries.refund r join recoveries.advance_share s on s.id = r.share_id
    where s.user_id = ${userId} and r.movement_id = any(${own})
  `
  const fundings = await sql<{ id: string; reservesCommitmentId: string }[]>`
    select movement_id as id, commitment_id as reserves_commitment_id
    from recoveries.reserve_funding where movement_id = any(${own})
  `
  const shares = Map.groupBy(await sharesOn(sql, userId, { movementIds: own }), (share) => share.movementId)

  // One of the three at most: an expense is shared, an income pays back or was received for something.
  const links = new Map<string, RecoveryLinks>()
  const tie = (id: string, link: Partial<RecoveryLinks>) =>
    links.set(id, {
      refundsShareId: null,
      reservesCommitmentId: null,
      refundsMovementId: null,
      refundsCommitmentId: null,
      shares: [],
      ...link,
    })
  for (const { id, ...link } of [...refunds, ...fundings]) tie(id, link)
  for (const [id, owed] of shares) if (id) tie(id, { shares: owed })
  return links
}

/** The incomes that pay these shares back, in no order; those of someone else's shares are left out. One query. */
export async function refundsAmong(
  sql: Executor,
  userId: string,
  shareIds: readonly string[],
): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    select r.movement_id as id
    from recoveries.refund r join recoveries.advance_share s on s.id = r.share_id
    where s.user_id = ${userId} and s.id = any(${[...shareIds]})
  `
  return rows.map(({ id }) => id)
}

/**
 * The incomes that are money coming back: those that pay a share back, and those
 * received for a commitment, ended or not. They are nothing earned, and what
 * they would be missing (a category) is carried by the expenses they come off.
 * In no order. Two queries, however many there are.
 */
export async function returnedIncomes(sql: Executor, userId: string): Promise<string[]> {
  const commitmentIds = await commitmentIdsOf(sql, userId)
  const rows = await sql<{ id: string }[]>`
    select r.movement_id as id
    from recoveries.refund r join recoveries.advance_share s on s.id = r.share_id
    where s.user_id = ${userId}
    union
    select movement_id from recoveries.reserve_funding where commitment_id = any(${commitmentIds})
  `
  return rows.map(({ id }) => id)
}
