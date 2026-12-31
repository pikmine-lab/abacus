import type { IncomeLinks } from '@abacus/recoveries'
import type { AdvanceFilter } from '@abacus/recoveries/vocabulary'
import type { LevyDue, Movement } from '../../domain/types.ts'
import type { Executor } from '../client.ts'

/** What the ledger's row carries for the modules that will own it. */
export type StoredLinks = Pick<
  Movement,
  | 'activityId'
  | 'vatAmount'
  | 'invoiceId'
  | 'levyId'
  | 'levyEntry'
  | 'levyPeriodStart'
  | 'levyInstalment'
  | 'commitmentId'
>

export async function storedLinks(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<(StoredLinks & { id: string })[]> {
  if (ids.length === 0) return []
  return await sql<(StoredLinks & { id: string })[]>`
    select id, activity_id, vat_amount, invoice_id, levy_id, levy_entry, levy_period_start, levy_instalment,
           commitment_id
    from movement where user_id = ${userId} and id in ${sql(ids)}
  `
}

/** The filters on what the ledger does not know of a movement. Each one given has to hold. */
export interface LinkFilters {
  /** `null`: what belongs to no activity, transfers included. */
  activityId?: string | null
  /** The occurrences of a commitment, and not the money received for it. */
  commitmentId?: string
  /**
   * One side of the advance mechanism: the advanced expenses in one state of
   * their claim, or the incomes refunding one.
   */
  advances?: AdvanceFilter
  /** The incomes paying back these shares. */
  refundsShareIds?: readonly string[]
  /**
   * What a missing category is missing on. Not a refund: the advance it brings
   * back carries the category, and the analysis leaves refunds out of every row
   * the selection must add up to. Nor an income feeding a reserve, which the
   * occurrences drawing from it carry for the same reason.
   */
  uncategorised?: boolean
  /** Paying back no share, feeding no reserve and settling no invoice: an income that says nothing of what it is yet. */
  unlinked?: boolean
}

/** The filters that the columns of the movement answer, and what the module of the recoveries answered to the others. */
export interface OwnLinkFilters extends Pick<LinkFilters, 'activityId' | 'commitmentId' | 'unlinked'> {
  /** Lists of movements, each of which has to hold the ones kept. */
  within: readonly (readonly string[])[]
  /** The incomes that are money coming back, to leave out. */
  returned: readonly string[] | null
}

/**
 * The movements that filters on links keep (`among`), or those they leave out
 * (`except`) when none of them says what it keeps: a movement has no link far
 * more often than it has one. Null when no filter is given.
 */
export async function linkedIds(
  sql: Executor,
  userId: string,
  { activityId, commitmentId, within, returned, unlinked }: OwnLinkFilters,
): Promise<{ among: string[] } | { except: string[] } | null> {
  const kept = [
    activityId ? sql`and m.activity_id = ${activityId}` : null,
    commitmentId ? sql`and m.commitment_id = ${commitmentId}` : null,
    ...within.map((ids) => sql`and m.id = any(${[...ids]}::uuid[])`),
  ].filter((clause) => clause !== null)
  const leftOut = [
    activityId === null ? sql`or m.activity_id is not null` : null,
    returned ? sql`or m.id = any(${[...returned]}::uuid[])` : null,
    unlinked ? sql`or m.invoice_id is not null` : null,
  ].filter((clause) => clause !== null)
  if (kept.length + leftOut.length === 0) return null

  const linked = leftOut.reduce((clauses, clause) => sql`${clauses} ${clause}`, sql`false`)
  const rows = await sql<{ id: string }[]>`
    select m.id from movement m
    where m.user_id = ${userId}
    ${kept.length > 0 ? kept.reduce((clauses, clause) => sql`${clauses} ${clause}`, sql`and not (${linked})`) : sql`and (${linked})`}
  `
  const ids = rows.map(({ id }) => id)
  return kept.length > 0 ? { among: ids } : { except: ids }
}

/** Writes the links given, once checked, on a movement already recorded. */
export async function writeLinks(
  tx: Executor,
  movementId: string,
  links: Partial<StoredLinks & IncomeLinks>,
): Promise<void> {
  await tx`update movement set ${tx(links)}, updated_at = now() where id = ${movementId}`
}

/** An amount as a two-decimal column keeps it, rounded by the database that would round it. */
export async function roundedToCents(tx: Executor, amount: string): Promise<string> {
  const [row] = await tx<[{ cents: string }]>`select round(${amount}::numeric, 2) as cents`
  return row.cents
}

/** The investment operation a movement paid for stands without it. */
export async function detachOperation(tx: Executor, userId: string, movementId: string): Promise<void> {
  await tx`
    update investment_operation set movement_id = null, updated_at = now()
    where user_id = ${userId} and movement_id = ${movementId}
  `
}

/** What the columns of a movement say an income is tied to, where the tables of the recoveries say something else. */
export interface RecoveryGap {
  userId: string
  movementId: string
  links: IncomeLinks
}

/**
 * The gaps of every movement, or of these and of the incomes that pay these
 * shares back, on either side. By ascending share, the order a gesture holds
 * several of them in.
 */
export async function recoveryGapsIn(
  tx: Executor,
  named?: { movementIds: readonly string[]; shareIds?: readonly string[] },
): Promise<RecoveryGap[]> {
  const { movementIds = [], shareIds = [] } = named ?? {}
  const rows = await tx<(IncomeLinks & { userId: string; movementId: string })[]>`
    select m.user_id, m.id as movement_id, m.refunds_share_id, m.reserves_commitment_id
    from ledger.movement m
    left join recoveries.refund r on r.movement_id = m.id
    left join recoveries.reserve_funding f on f.movement_id = m.id
    where (m.refunds_share_id is distinct from r.share_id
           or m.reserves_commitment_id is distinct from f.commitment_id)
      ${
        named
          ? tx`and m.id in (
              select unnest(${[...movementIds]}::uuid[])
              union select id from ledger.movement where refunds_share_id = any(${[...shareIds]}::uuid[])
              union select movement_id from recoveries.refund where share_id = any(${[...shareIds]}::uuid[])
            )`
          : tx``
      }
    order by m.refunds_share_id, m.id
  `
  return rows.map(({ userId, movementId, ...links }) => ({ userId, movementId, links }))
}

/** The shares these movements pay back, as their columns say it. */
export async function sharesPaidBackBy(tx: Executor, movementIds: readonly string[]): Promise<string[]> {
  if (movementIds.length === 0) return []
  const rows = await tx<{ id: string }[]>`
    select distinct refunds_share_id as id from ledger.movement
    where id = any(${[...movementIds]}) and refunds_share_id is not null
  `
  return rows.map(({ id }) => id)
}

/** The commitment a movement was received for, as its column says it; null for none, or someone else's movement. */
export async function commitmentFedBy(sql: Executor, userId: string, id: string): Promise<string | null> {
  const [row] = await sql<{ reservesCommitmentId: string | null }[]>`
    select reserves_commitment_id from ledger.movement where user_id = ${userId} and id = ${id}
  `
  return row?.reservesCommitmentId ?? null
}

/** A movement tied to a commitment on its own row, and missing from the payments. */
export interface UnpaidLink {
  userId: string
  movementId: string
  commitmentId: string
}

const unpaid = (tx: Executor) => tx`
  m.commitment_id is not null
  and not exists (select from commitments.payment p where p.movement_id = m.id)
`

export async function unpaidCommitments(tx: Executor): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    select distinct m.commitment_id as id from ledger.movement m where ${unpaid(tx)}
  `
  return rows.map(({ id }) => id)
}

/** Those of some commitments, each kept until the transaction ends: it can still be corrected, and no longer deleted. */
export async function unpaidMovements(tx: Executor, commitmentIds: readonly string[]): Promise<UnpaidLink[]> {
  if (commitmentIds.length === 0) return []
  return [
    ...(await tx<UnpaidLink[]>`
      select m.user_id, m.id as movement_id, m.commitment_id from ledger.movement m
      where m.commitment_id in ${tx(commitmentIds)} and ${unpaid(tx)}
      order by m.id for key share of m
    `),
  ]
}

export async function setLevyDue(tx: Executor, movementId: string, due: LevyDue): Promise<Movement> {
  const [movement] = await tx<Movement[]>`
    update movement set
      levy_id = ${due.levyId},
      levy_entry = ${due.entry},
      levy_period_start = ${due.periodStart},
      levy_instalment = ${due.instalment}
    where id = ${movementId}
    returning *
  `
  return movement!
}

export async function getMovement(tx: Executor, userId: string, id: string): Promise<Movement | undefined> {
  const [movement] = await tx<Movement[]>`select * from movement where user_id = ${userId} and id = ${id}`
  return movement
}
