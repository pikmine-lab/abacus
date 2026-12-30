import type { CalendarDate } from '@abacus/kernel'
import type { Executor } from '@abacus/platform'
import { cursorAt, positionIn } from './cursor.ts'
import { getMovements } from './movements.ts'
import type { LedgerMovement } from './rows.ts'
import { type MovementKind, type MovementSort, type SearchTerm, searchTerms } from './vocabulary.ts'

/**
 * The movements of a person, chosen, sorted and read a page at a time, and what
 * a whole selection adds up to.
 *
 * What other modules attach to a movement is not read here. A filter on it is
 * theirs to answer: they give the movements it keeps (`among`) or leaves out
 * (`except`), and the list sorts and pages what is left.
 */
export interface MovementFilters {
  ids?: readonly string[]
  from?: CalendarDate
  to?: CalendarDate
  /**
   * What the window selects on: the day the money moved (`cash`, the default),
   * or the month the movement is about (`accrual`, which rounds the window out
   * to whole months, the finest a movement is attached to).
   */
  reading?: 'cash' | 'accrual'
  kind?: MovementKind
  accountId?: string
  actorId?: string
  /** `null`: the expenses and incomes without one. A transfer never carries any, so it misses none. */
  categoryId?: string | null
  /** What the card paid, or was credited back. */
  cardId?: string
  /** What this card statement debits. */
  statementId?: string
  /** Free text, read word by word (`searchTerms`): every word must be found on the movement. */
  search?: string
  among?: readonly string[]
  except?: readonly string[]
}

/** The same three cases as `kindOf`, which reads them off a row. */
function kindIs(sql: Executor, kind: MovementKind) {
  if (kind === 'income') return sql`m.source_account_id is null`
  return kind === 'transfer'
    ? sql`(m.source_account_id is not null and m.target_account_id is not null)`
    : sql`(m.source_account_id is not null and m.target_account_id is null)`
}

function inWindow(sql: Executor, { from, to, reading }: MovementFilters) {
  const accrual = reading === 'accrual'
  const since = accrual
    ? sql`and m.counted_in_month >= date_trunc('month', ${from ?? null}::date)`
    : sql`and m.happened_on >= ${from ?? null}`
  const until = accrual
    ? sql`and m.counted_in_month <= date_trunc('month', ${to ?? null}::date)`
    : sql`and m.happened_on <= ${to ?? null}`
  return sql`${from ? since : sql``} ${to ? until : sql``}`
}

/**
 * One word of a search, found anywhere on the movement: its note, either
 * counterparty by name or by one of its aliases (the name the person typed is
 * the one they remember), its category or that category's group, either
 * account, and its amount when the word reads as one. Case and accents never
 * count, on either side.
 */
function holdsWord(sql: Executor, { text, amount }: SearchTerm) {
  const fragment = `%${text.replace(/[\\%_]/g, '\\$&')}%`
  const like = (column: string) => sql`unaccent(${sql(column)}) ilike unaccent(${fragment})`
  return sql`and (
    ${like('m.note')}
    or exists (
      select from ledger.actor a
      where a.id in (m.source_actor_id, m.target_actor_id)
        and (${like('a.name')} or exists (
          select from ledger.actor_alias al where al.actor_id = a.id and ${like('al.alias')}
        ))
    )
    or exists (
      select from ledger.category c
      where c.id = m.category_id and (${like('c.name')} or ${like('c.group_label')})
    )
    or exists (
      select from ledger.account ac
      where ac.id in (m.source_account_id, m.target_account_id) and ${like('ac.name')}
    )
    ${
      amount
        ? sql`or (m.amount >= ${amount.from} and m.amount < ${amount.to})
              or (m.original_amount >= ${amount.from} and m.original_amount < ${amount.to})`
        : sql``
    }
  )`
}

/** What a selection keeps, written once: the list and its totals have to agree on it. */
function selected(sql: Executor, userId: string, f: MovementFilters) {
  const category =
    f.categoryId === null
      ? sql`and m.category_id is null and not ${kindIs(sql, 'transfer')}`
      : f.categoryId === undefined
        ? sql``
        : sql`and m.category_id = ${f.categoryId}`
  return sql`
    m.user_id = ${userId}
    ${f.ids ? sql`and m.id = any(${[...f.ids]}::uuid[])` : sql``}
    ${f.among ? sql`and m.id = any(${[...f.among]}::uuid[])` : sql``}
    ${f.except ? sql`and m.id <> all(${[...f.except]}::uuid[])` : sql``}
    ${inWindow(sql, f)}
    ${f.kind ? sql`and ${kindIs(sql, f.kind)}` : sql``}
    ${f.accountId ? sql`and ${f.accountId} in (m.source_account_id, m.target_account_id)` : sql``}
    ${f.actorId ? sql`and ${f.actorId} in (m.source_actor_id, m.target_actor_id)` : sql``}
    ${category}
    ${f.cardId ? sql`and m.card_id = ${f.cardId}` : sql``}
    ${f.statementId ? sql`and m.card_statement_id = ${f.statementId}` : sql``}
    ${searchTerms(f.search).reduce((words, term) => sql`${words} ${holdsWord(sql, term)}`, sql``)}
  `
}

/** What each movement is sorted on. Three of them are names, joined below: an id would rank by nothing. */
function keyOf(sql: Executor, field: MovementSort['field']) {
  switch (field) {
    case 'amount':
      return sql`m.amount`
    // The counterparty as a row reads it: the actor on either side, and on a
    // transfer the account the money left, which is what its label starts with.
    case 'counterparty':
      return sql`case when ${kindIs(sql, 'transfer')} then source.name else actor.name end`
    // The account of the person. A transfer names no single one: it has no key.
    case 'account':
      return sql`case when not ${kindIs(sql, 'transfer')} then coalesce(source.name, target.name) end`
    case 'category':
      return sql`category.name`
    // The day closes every sort already.
    case 'date':
      return sql`null`
  }
}

/** What stands after a position. Compared here in SQL, in the collation the rows are sorted in. */
function beyond(sql: Executor, sort: MovementSort, cursor: string) {
  const { key, day, recordedAt, id } = positionIn(cursor, sort)
  const way = sort.direction === 'asc' ? sql`>` : sql`<`
  const tied = sql`(happened_on, recorded_at, id) < (${day}, ${recordedAt}, ${id})`
  if (sort.field === 'date')
    // Said on the day alone too, which the index on it can start from.
    return sql`
      happened_on ${way}= ${day}
      and (happened_on ${way} ${day} or (recorded_at, id) < (${recordedAt}, ${id}))
    `
  if (key === null) return sql`key is null and ${tied}`
  return sql`(key ${way} ${key} or key is null or (key = ${key} and ${tied}))`
}

/**
 * The movements of a selection, `limit` at a time. `next`, passed back as
 * `after` with the same sort, reads the following page; it is null on the last
 * one. A movement recorded or deleted in between makes none of the others come
 * twice or go missing. Refuses with `bad_cursor` an `after` that no page gave,
 * or gave for another sort.
 *
 * What a movement does not have (the category of one never filed, the account
 * of a transfer) comes last whichever way the list runs. Among equals the most
 * recent comes first, both ways too: by its day, then by the instant it was
 * recorded. The id closes the order, since what one transaction records shares
 * its instant: a list that reshuffles under an unchanged filter reads as data
 * moving.
 */
export async function listMovements(
  sql: Executor,
  userId: string,
  filters: MovementFilters,
  { sort, limit, after }: { sort: MovementSort; limit: number; after?: string },
): Promise<{ movements: LedgerMovement[]; next: string | null }> {
  const way = sort.direction === 'asc' ? sql`asc` : sql`desc`
  // The order names `listed.key`: `key` alone is the text given back, which sorts 100 before 16.
  const rows = await sql<{ id: string; day: CalendarDate; recordedAt: string; key: string | null }[]>`
    with listed as (
      select m.id, m.happened_on, m.created_at,
             (extract(epoch from m.created_at) * 1000000)::bigint as recorded_at,
             ${keyOf(sql, sort.field)} as key
      from ledger.movement m
      left join ledger.actor on actor.id = coalesce(m.source_actor_id, m.target_actor_id)
      left join ledger.account source on source.id = m.source_account_id
      left join ledger.account target on target.id = m.target_account_id
      left join ledger.category on category.id = m.category_id
      where ${selected(sql, userId, filters)}
    )
    select id, happened_on as day, recorded_at, key::text as key
    from listed
    ${after === undefined ? sql`` : sql`where ${beyond(sql, sort, after)}`}
    order by ${sort.field === 'date' ? sql`listed.happened_on ${way}` : sql`listed.key ${way} nulls last, listed.happened_on desc`},
             listed.created_at desc, listed.id desc
    limit ${limit + 1}
  `
  const page = rows.slice(0, limit)
  const last = rows.length > limit ? page.at(-1) : undefined
  return {
    movements: await getMovements(
      sql,
      userId,
      page.map(({ id }) => id),
    ),
    next: last ? cursorAt(sort, last) : null,
  }
}

/**
 * What a whole selection holds, whatever a page shows of it. The sums leave the
 * ghosts out, as every analysis does, or the list and the analysis would answer
 * two figures for one period. The count does not: it says how many movements
 * the list has.
 */
export async function selectionTotals(
  sql: Executor,
  userId: string,
  filters: MovementFilters,
): Promise<{ count: number; expense: string; income: string; transfer: string }> {
  const sumOf = (kind: MovementKind) =>
    sql`coalesce(sum(m.amount) filter (where ${kindIs(sql, kind)} and not m.ghost), 0)::numeric(14,2)`
  const [totals] = await sql<[{ count: number; expense: string; income: string; transfer: string }]>`
    select count(*)::int as count, ${sumOf('expense')} as expense, ${sumOf('income')} as income,
           ${sumOf('transfer')} as transfer
    from ledger.movement m
    where ${selected(sql, userId, filters)}
  `
  return totals
}
