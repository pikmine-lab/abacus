import { amountOf, type CalendarDate, currency as currencyOf, money, round } from '@abacus/kernel'
import { type MovementEdit, type RateNeed, rateNeedsOf } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { type Commitment, commitmentOf, holdCommitment, type Installment, resyncFinancing } from './rows.ts'
import { MAX_INSTALLMENTS } from './vocabulary.ts'

/*
 * The written plan of a financing, and its revision. A plan that could not be
 * corrected would be worse than none: what is left to pay derives from it.
 */

/** Every line is kept to the cent, whatever its currency. */
const CENTS = currencyOf('EUR')
const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/
/** The first amount too long for its column, which keeps ten digits before the point. */
const TOO_LARGE = 1e10

/** A line amount as its column keeps it, or null when it is not one: at least a cent once rounded. */
function kept(amount: string): string | null {
  if (!PLAIN_DECIMAL.test(amount)) return null
  const rounded = amountOf(round(money(amount, CENTS)))
  return Number(rounded) > 0 && Number(rounded) < TOO_LARGE ? rounded : null
}

async function linesOf(sql: Executor, commitmentId: string): Promise<Installment[]> {
  return await sql<Installment[]>`
    select id, position, due_on, amount, movement_id from commitments.financing_installment
    where commitment_id = ${commitmentId}
    order by position
  `
}

/** The lines of a financing, in the order of the contract. Refuses `commitment_not_found`. */
export async function financingSchedule(
  sql: Executor,
  userId: string,
  id: string,
  on: CalendarDate,
): Promise<Installment[]> {
  await commitmentOf(sql, userId, id, on)
  return await linesOf(sql, id)
}

/** One line of a revised plan: the one it keeps, by its id, or a new one. */
export interface RevisionLine {
  id?: string | undefined
  dueOn: CalendarDate
  amount: string
}

/** The rates a revision converts at: one per paid line whose amount changes, on the day it now states. */
export async function revisionRateNeeds(
  sql: Executor,
  userId: string,
  id: string,
  lines: readonly RevisionLine[],
  _today: CalendarDate,
): Promise<RateNeed[]> {
  const [commitment] = await sql<{ currency: string }[]>`
    select currency from commitments.commitment where user_id = ${userId} and id = ${id}
  `
  if (!commitment || commitment.currency === 'EUR') return []
  const known = new Map((await linesOf(sql, id)).map((line) => [line.id, line]))
  return lines.flatMap((line) => {
    const existing = line.id === undefined ? undefined : known.get(line.id)
    const amount = kept(line.amount)
    if (!existing?.movementId || amount === null || amount === existing.amount) return []
    return rateNeedsOf({ happenedOn: line.dueOn, currency: commitment.currency })
  })
}

export interface Revision {
  commitment: Commitment
  /** The movements that paid a line the revision drops: they go with their line. */
  removed: string[]
  /** What the revision changes of the movements that paid the lines it keeps. */
  corrected: { movementId: string; edit: MovementEdit }[]
  lines: readonly RevisionLine[]
}

/**
 * Holds the financing and says what revising its plan does to what was already
 * paid. The revision is the whole plan: each line it keeps by its id, and their
 * order is the order of the contract. A paid line carries what really left the
 * account, so a new amount or a new day is also its movement's; a day moved
 * alone keeps the euros the bank took.
 *
 * Refuses `commitment_not_found`, `not_a_financing`, `schedule_empty`,
 * `schedule_too_long` (a plan already longer than the bound stays revisable, it
 * only cannot grow), `bad_amount`, `installment_not_found` and
 * `installment_repeated`.
 */
export async function planRevision(
  tx: Executor,
  userId: string,
  id: string,
  lines: readonly RevisionLine[],
  today: CalendarDate,
): Promise<Revision> {
  const commitment = await holdCommitment(tx, userId, id, today)
  if (commitment.kind !== 'financing')
    throw new Refusal('not_a_financing', 'Only a financing carries a written schedule')
  if (lines.length === 0)
    throw new Refusal(
      'schedule_empty',
      'A financing keeps at least one installment: close it instead of emptying its plan',
    )
  await tx`select from commitments.financing_installment where commitment_id = ${id} for update`
  const current = await linesOf(tx, id)
  if (lines.length > MAX_INSTALLMENTS && lines.length > current.length)
    throw new Refusal('schedule_too_long', `A schedule holds ${MAX_INSTALLMENTS} lines at most`)

  const known = new Map(current.map((line) => [line.id, line]))
  const keptIds = new Set<string>()
  const corrected: Revision['corrected'] = []
  for (const line of lines) {
    const amount = kept(line.amount)
    if (amount === null) throw new Refusal('bad_amount', 'An installment is at least a cent')
    if (line.id === undefined) continue
    const existing = known.get(line.id)
    if (!existing) throw new Refusal('installment_not_found', `No installment ${line.id} in this financing`)
    if (keptIds.has(line.id))
      throw new Refusal('installment_repeated', `Installment ${line.id} appears twice in the revision`)
    keptIds.add(line.id)

    const amountChanged = amount !== existing.amount
    if (!existing.movementId || (!amountChanged && line.dueOn === existing.dueOn)) continue
    corrected.push({
      movementId: existing.movementId,
      edit: {
        happenedOn: line.dueOn,
        ...(amountChanged && {
          amount: line.amount,
          ...(commitment.currency !== 'EUR' && { currency: commitment.currency }),
        }),
      },
    })
  }
  const removed = current.flatMap((line) =>
    !keptIds.has(line.id) && line.movementId ? [line.movementId] : [],
  )
  return { commitment, removed, corrected, lines }
}

/**
 * Writes the revised plan, and what the financing derives from it. The movements
 * of `removed` are released and deleted before, those of `corrected` corrected
 * after: a module writes its own tables alone.
 */
export async function applyRevision(
  tx: Executor,
  userId: string,
  revision: Revision,
  today: CalendarDate,
): Promise<Commitment> {
  const { id } = revision.commitment
  const current = await linesOf(tx, id)
  const keptIds = new Set(revision.lines.map((line) => line.id))
  const dropped = current.filter((line) => !keptIds.has(line.id)).map((line) => line.id)
  if (dropped.length > 0) await tx`delete from commitments.financing_installment where id in ${tx(dropped)}`

  // The (commitment, position) unique index is checked row by row: the old
  // positions move out of the way before the new ones are written.
  const highest = current.reduce((max, line) => Math.max(max, line.position), 0)
  await tx`
    update commitments.financing_installment set position = position + ${highest + revision.lines.length}
    where commitment_id = ${id}
  `
  const added: { commitmentId: string; position: number; dueOn: string; amount: string }[] = []
  for (const [index, { id: lineId, dueOn, amount }] of revision.lines.entries()) {
    const position = index + 1
    if (lineId === undefined) added.push({ commitmentId: id, position, dueOn, amount })
    else
      await tx`
        update commitments.financing_installment
        set position = ${position}, due_on = ${dueOn}, amount = ${amount}, updated_at = now()
        where id = ${lineId}
      `
  }
  if (added.length > 0) await tx`insert into commitments.financing_installment ${tx(added)}`

  await resyncFinancing(tx, id)
  return await commitmentOf(tx, userId, id, today)
}
