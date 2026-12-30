import { type SearchTerm, searchTerms } from '../../domain/search.ts'
import type { SortChoice } from '../../domain/sort.ts'
import type { AdvanceFilter, LevyDue, Movement, MovementKind, Reading } from '../../domain/types.ts'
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

/** Takes away everything that points at a movement: its shares go, the rest stands without it. */
export async function detachFromMovement(tx: Executor, movementId: string): Promise<void> {
  await tx`delete from advance_share where movement_id = ${movementId}`
  await tx`update financing_installment set movement_id = null, updated_at = now() where movement_id = ${movementId}`
  await tx`update investment_operation set movement_id = null, updated_at = now() where movement_id = ${movementId}`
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

export interface MovementFilters {
  /** One movement, read with everything the list reads on a row. */
  id?: string | undefined
  /** These movements, read the same way in one query. */
  ids?: string[] | undefined
  /** The incomes paying back these shares: what came back of an advance, movement by movement. */
  refundsShareIds?: string[] | undefined
  from?: string | undefined
  to?: string | undefined
  /**
   * What the window above selects on: the settlement day (`cash`, the
   * default), or the month the movement is about (`accrual`, which rounds the
   * window out to whole months, as every accrual reading does).
   */
  reading?: Reading | undefined
  kind?: MovementKind | undefined
  accountId?: string | undefined
  actorId?: string | undefined
  /**
   * `null` selects the expenses and incomes carrying no category, the ones
   * left to categorise. A transfer never carries one (the schema refuses it),
   * so it is not missing one either; nor is a refund, the advance it brings
   * back carrying the category, and the analysis leaving refunds out of every
   * row the selection must add up to; nor is an income feeding a reserve,
   * which the occurrences drawing from it carry for the same reason.
   */
  categoryId?: string | null | undefined
  /** `null` selects what belongs to no activity, transfers included. */
  activityId?: string | null | undefined
  commitmentId?: string | undefined
  /** What a card paid, or was credited back. */
  cardId?: string | undefined
  /** Free text, read word by word (`searchTerms`): every word must be found on the movement. */
  search?: string | undefined
  /**
   * One side of the advance mechanism: the advanced expenses in one state of
   * their claim, or the incomes refunding one. Each row stays dated on its own
   * day, so the window selects an advance on the day it was paid and a refund
   * on the day the money came back.
   */
  advances?: AdvanceFilter | undefined
  /** Paying back no share, feeding no reserve and settling no invoice: an income that says nothing of what it is yet. */
  unlinked?: boolean | undefined
  limit?: number | undefined
  /** How the selection is ordered; the date, newest first, by default. */
  sort?: SortChoice<MovementSortField> | undefined
}

/**
 * What a movement list can be ordered on: the columns a reader sees, and
 * nothing else. Three of them are names held elsewhere, so the sort joins what
 * it needs rather than ordering on an id, which would rank by nothing.
 */
export type MovementSortField = 'date' | 'counterparty' | 'account' | 'category' | 'amount'

/** Whether ordering needs the names, which only three criteria do. */
function sortsOnName(field: MovementSortField): boolean {
  return field === 'counterparty' || field === 'account' || field === 'category'
}

function orderKey(tx: Executor, field: MovementSortField) {
  switch (field) {
    case 'amount':
      return tx`m.amount`
    // The counterparty as the row reads it: the actor on either side, and on a
    // transfer the account the money left, which is what its label starts with.
    case 'counterparty':
      return tx`case when m.kind = 'transfer' then sac.name else coalesce(sa.name, ta.name) end`
    // The owned account the money moved on. A transfer names no single one, so
    // it sorts as unknown and lands at the end, where the row says so too.
    case 'account':
      return tx`case when m.kind = 'transfer' then null else coalesce(sac.name, tac.name) end`
    case 'category':
      return tx`cat.name`
    default:
      return tx`m.happened_on`
  }
}

/**
 * The ordering clause. The date and the creation stamp close every sort, so
 * two rows carrying the same amount never swap places between two reads: a
 * list that reshuffles under an unchanged filter reads as data moving.
 */
function movementOrder(tx: Executor, sort: SortChoice<MovementSortField>) {
  const key = orderKey(tx, sort.field)
  const way = sort.direction === 'asc' ? tx`asc` : tx`desc`
  return tx`order by ${key} ${way} nulls last, m.happened_on desc, m.created_at desc`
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

/**
 * The filter clauses, written once: the list and its count must agree on what
 * "the current selection" means, and two copies of this would drift.
 */
function movementWhere(tx: Executor, userId: string, f: MovementFilters) {
  const accrual = f.reading === 'accrual'
  return tx`
    where m.user_id = ${userId}
    ${f.id ? tx`and m.id = ${f.id}` : tx``}
    ${f.ids ? tx`and m.id::text = any(${f.ids}::text[])` : tx``}
    ${f.refundsShareIds ? tx`and m.refunds_share_id::text = any(${f.refundsShareIds}::text[])` : tx``}
    ${f.from ? (accrual ? tx`and m.counted_in_month >= date_trunc('month', ${f.from}::date)` : tx`and m.happened_on >= ${f.from}`) : tx``}
    ${f.to ? (accrual ? tx`and m.counted_in_month <= date_trunc('month', ${f.to}::date)` : tx`and m.happened_on <= ${f.to}`) : tx``}
    ${f.kind ? tx`and m.kind = ${f.kind}` : tx``}
    ${f.accountId ? tx`and (m.source_account_id = ${f.accountId} or m.target_account_id = ${f.accountId})` : tx``}
    ${f.actorId ? tx`and (m.source_actor_id = ${f.actorId} or m.target_actor_id = ${f.actorId})` : tx``}
    ${
      f.categoryId === null
        ? tx`and m.category_id is null and m.kind <> 'transfer' and m.refunds_share_id is null
             and m.reserves_commitment_id is null`
        : f.categoryId
          ? tx`and m.category_id = ${f.categoryId}`
          : tx``
    }
    ${f.activityId === null ? tx`and m.activity_id is null` : f.activityId ? tx`and m.activity_id = ${f.activityId}` : tx``}
    ${f.commitmentId ? tx`and m.commitment_id = ${f.commitmentId}` : tx``}
    ${f.cardId ? tx`and m.card_id = ${f.cardId}` : tx``}
    ${f.advances ? advanceWhere(tx, f.advances) : tx``}
    ${f.unlinked ? tx`and m.refunds_share_id is null and m.reserves_commitment_id is null and m.invoice_id is null` : tx``}
    ${searchTerms(f.search).reduce((clauses, term) => tx`${clauses} ${searchWhere(tx, term)}`, tx``)}
  `
}

/**
 * One word of a search, found anywhere on the movement: its note, either
 * counterparty by name or by one of its aliases (the name the person typed is
 * the one they remember), its category or that category's group, either
 * account, and its amount when the word reads as one. Case and accents never
 * count, on either side.
 */
function searchWhere(tx: Executor, term: SearchTerm) {
  const fragment = `%${term.text.replace(/[\\%_]/g, '\\$&')}%`
  const like = (column: string) => tx`unaccent(${tx(column)}) ilike unaccent(${fragment})`
  return tx`and (
    ${like('m.note')}
    or exists (
      select 1 from actor a
      where a.id in (m.source_actor_id, m.target_actor_id)
        and (${like('a.name')} or exists (
          select 1 from actor_alias al where al.actor_id = a.id and ${like('al.alias')}
        ))
    )
    or exists (
      select 1 from category c
      where c.id = m.category_id and (${like('c.name')} or ${like('c.group_label')})
    )
    or exists (
      select 1 from account ac
      where ac.id in (m.source_account_id, m.target_account_id) and ${like('ac.name')}
    )
    ${
      term.amount
        ? tx`or (m.amount >= ${term.amount.from} and m.amount < ${term.amount.to})
             or (m.original_amount >= ${term.amount.from} and m.original_amount < ${term.amount.to})`
        : tx``
    }
  )`
}

export async function listMovements(
  tx: Executor,
  userId: string,
  f: MovementFilters = {},
): Promise<Movement[]> {
  const sort = f.sort ?? { field: 'date' as const, direction: 'desc' as const }
  // Only when the order asks for them: a list read by date pays for no join.
  const named = sortsOnName(sort.field)
  return await tx<Movement[]>`
    select m.*,
      exists (
        select 1 from card_statement cs where cs.id = m.card_statement_id and cs.debited_on is null
      ) as awaiting_debit,
      -- Only an advance has refunds to sum: every other row reads null there.
      case when exists (select 1 from advance_share s where s.movement_id = m.id)
           then coalesce(er.share_refunded, 0) end as refunded,
      er.last_refunded_on,
      er.drawn,
      rs.movement_id as refunds_movement_id,
      rs.commitment_id as refunds_commitment_id
    from movement m
    left join expense_refund er on er.movement_id = m.id
    left join advance_share rs on rs.id = m.refunds_share_id
    ${
      named
        ? tx`left join actor sa on sa.id = m.source_actor_id
             left join actor ta on ta.id = m.target_actor_id
             left join account sac on sac.id = m.source_account_id
             left join account tac on tac.id = m.target_account_id
             left join category cat on cat.id = m.category_id`
        : tx``
    }
    ${movementWhere(tx, userId, f)}
    ${movementOrder(tx, sort)}
    limit ${f.limit ?? 100}
  `
}

export interface MovementSelection {
  count: string
  expense: string
  income: string
  transfer: string
}

/**
 * Totals of the current selection, so a filtered list carries its own sum.
 *
 * The sums leave ghosts out, as every analysis does: a selection answering a
 * different figure than the Analyse screen for the same period would make one
 * of the two wrong without saying which. The count does not: it says how many
 * rows the selection holds, which is what the list shows and what "afficher
 * plus" counts down.
 */
export async function selectionTotals(
  tx: Executor,
  userId: string,
  f: MovementFilters = {},
): Promise<MovementSelection> {
  const [row] = await tx<MovementSelection[]>`
    select count(*) as count,
           coalesce(sum(m.amount) filter (where m.kind = 'expense' and m.ghost = false), 0)::numeric(14,2) as expense,
           coalesce(sum(m.amount) filter (where m.kind = 'income' and m.ghost = false), 0)::numeric(14,2) as income,
           coalesce(sum(m.amount) filter (where m.kind = 'transfer' and m.ghost = false), 0)::numeric(14,2) as transfer
    from movement m
    ${movementWhere(tx, userId, f)}
  `
  return row!
}
