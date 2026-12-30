import type { AdvanceFilter, LevyDue, Movement } from '../../domain/types.ts'
import type { Executor } from '../client.ts'

/** What the ledger's row carries for the modules that will own it. */
export type MovementLinks = Pick<
  Movement,
  | 'activityId'
  | 'vatAmount'
  | 'invoiceId'
  | 'levyId'
  | 'levyEntry'
  | 'levyPeriodStart'
  | 'levyInstalment'
  | 'commitmentId'
  | 'reservesCommitmentId'
  | 'refundsShareId'
>

export async function movementLinks(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<(MovementLinks & { id: string })[]> {
  if (ids.length === 0) return []
  return await sql<(MovementLinks & { id: string })[]>`
    select id, activity_id, vat_amount, invoice_id, levy_id, levy_entry, levy_period_start, levy_instalment,
           commitment_id, reserves_commitment_id, refunds_share_id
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

/**
 * The movements that filters on links keep (`among`), or those they leave out
 * (`except`) when none of them says what it keeps: a movement has no link far
 * more often than it has one. Null when no filter is given.
 */
export async function linkedIds(
  sql: Executor,
  userId: string,
  { activityId, commitmentId, advances, refundsShareIds, uncategorised, unlinked }: LinkFilters,
): Promise<{ among: string[] } | { except: string[] } | null> {
  const kept = [
    activityId ? sql`and m.activity_id = ${activityId}` : null,
    commitmentId ? sql`and m.commitment_id = ${commitmentId}` : null,
    advances ? advanceWhere(sql, advances) : null,
    refundsShareIds ? sql`and m.refunds_share_id = any(${[...refundsShareIds]}::uuid[])` : null,
  ].filter((clause) => clause !== null)
  const leftOut = [
    activityId === null ? sql`or m.activity_id is not null` : null,
    uncategorised || unlinked
      ? sql`or m.refunds_share_id is not null or m.reserves_commitment_id is not null`
      : null,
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

/** What a list says of a movement beside the ledger's own row. */
export interface ListedLinks extends MovementLinks {
  /** On an advance only: what came back of its shares, zero included, and the day the last of it landed. */
  refunded: string | null
  lastRefundedOn: string | null
  /** On an occurrence of a commitment with a reserve: what it drew from it. */
  drawn: string | null
  /** On a refund only: the expense it pays back, or the financing. */
  refundsMovementId: string | null
  refundsCommitmentId: string | null
}

/**
 * Reads the two halves of `expense_refund` one movement at a time: joined
 * whole, that view works out every advance of everyone for a single page.
 * `offset 0` keeps Postgres from joining them whole again.
 */
export async function listedLinks(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<(ListedLinks & { id: string })[]> {
  return await sql<(ListedLinks & { id: string })[]>`
    select m.id, m.activity_id, m.vat_amount, m.invoice_id, m.levy_id, m.levy_entry, m.levy_period_start,
           m.levy_instalment, m.commitment_id, m.reserves_commitment_id, m.refunds_share_id,
           case when exists (select 1 from advance_share s where s.movement_id = m.id)
                then coalesce(back.refunded, 0)::numeric(14,2) end as refunded,
           back.last_refunded_on, reserve.drawn,
           paid.movement_id as refunds_movement_id, paid.commitment_id as refunds_commitment_id
    from movement m
    left join advance_share paid on paid.id = m.refunds_share_id
    left join lateral (
      select r.refunded, r.last_refunded_on from share_refund r where r.movement_id = m.id offset 0
    ) back on true
    left join lateral (
      select d.drawn from reserve_draw d
      where d.commitment_id = m.commitment_id and d.movement_id = m.id and (d.drawn > 0 or d.counted > 0)
      offset 0
    ) reserve on true
    where m.user_id = ${userId} and m.id = any(${[...ids]}::uuid[])
  `
}

/** Writes the links given, once checked, on a movement already recorded. */
export async function writeLinks(
  tx: Executor,
  movementId: string,
  links: Partial<MovementLinks>,
): Promise<Movement> {
  const [movement] = await tx<Movement[]>`
    update movement set ${tx(links)}, updated_at = now() where id = ${movementId} returning *
  `
  return movement!
}

/** An amount as a two-decimal column keeps it, rounded by the database that would round it. */
export async function roundedToCents(tx: Executor, amount: string): Promise<string> {
  const [row] = await tx<[{ cents: string }]>`select round(${amount}::numeric, 2) as cents`
  return row.cents
}

/** Whether an income refunds one of the shares of a movement. */
export async function hasRefunds(tx: Executor, movementId: string): Promise<boolean> {
  const [row] = await tx<[{ refunded: boolean }]>`
    select exists (
      select 1 from movement r join advance_share s on s.id = r.refunds_share_id
      where s.movement_id = ${movementId}
    ) as refunded
  `
  return row.refunded
}

/** Holds a movement that is about to be deleted, until the transaction ends. */
export async function holdMovement(tx: Executor, movementId: string): Promise<void> {
  await tx`select from ledger.movement where id = ${movementId} for update`
}

/** Takes away what points at a movement: its shares go, the operation it paid for stands without it. */
export async function detachFromMovement(tx: Executor, movementId: string): Promise<void> {
  await tx`delete from advance_share where movement_id = ${movementId}`
  await tx`update investment_operation set movement_id = null, updated_at = now() where movement_id = ${movementId}`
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

/**
 * Where an advanced expense stands across its shares, each read from the
 * refunds linked to it: open while one share is neither back nor written off;
 * written off when none is open and one was closed short; settled once every
 * share is back. `claimState` in the domain reads the same three cases off a
 * listed row, and the two must agree.
 */
function advanceWhere(tx: Executor, filter: AdvanceFilter) {
  if (filter === 'refunds') return tx`and m.refunds_share_id is not null`
  const shareIs = (state: 'open' | 'written_off') => tx`
    exists (
      select 1 from advance_share s
      where s.movement_id = m.id
        and s.closed = ${state === 'written_off'}
        and s.amount > coalesce((select sum(r.amount) from movement r where r.refunds_share_id = s.id), 0)
    )
  `
  const advanced = tx`exists (select 1 from advance_share s where s.movement_id = m.id)`
  const state =
    filter === 'open'
      ? shareIs('open')
      : filter === 'written_off'
        ? tx`not ${shareIs('open')} and ${shareIs('written_off')}`
        : tx`not ${shareIs('open')} and not ${shareIs('written_off')}`
  return tx`and ${advanced} and ${state}`
}
