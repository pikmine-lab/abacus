import type { CalendarDate } from '@abacus/kernel'
import type { LedgerMovement } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { type Commitment, commitmentOf, holdCommitment, resyncFinancing, settledOn } from './rows.ts'
import type { CommitmentKind, Direction } from './vocabulary.ts'

/*
 * Which movement paid which commitment. The movement itself is the ledger's: a
 * gesture on one that paid an occurrence calls here, in its own transaction, so
 * that the schedule never says something else than what left the account.
 *
 * Such a gesture holds the commitment before it touches the movement
 * (holdPaidBy), as every gesture on the commitment does.
 */

/**
 * Keeps that a movement paid a commitment. Said again, it changes nothing: a
 * movement pays one commitment, the one it was written for. Refuses with
 * `commitment_not_found`.
 */
export async function recordPayment(
  tx: Executor,
  userId: string,
  commitmentId: string,
  movementId: string,
): Promise<void> {
  const [commitment] = await tx`
    select id from commitments.commitment where user_id = ${userId} and id = ${commitmentId}
  `
  if (!commitment) throw new Refusal('commitment_not_found', `No commitment ${commitmentId} for this user`)
  await tx`
    insert into commitments.payment (movement_id, commitment_id) values (${movementId}, ${commitmentId})
    on conflict (movement_id) do nothing
  `
}

/**
 * Holds the commitments these movements paid until the transaction ends, by
 * ascending id; nothing when they paid none and none is named. The movements are all those the
 * gesture is about, what one of them pays back or is paid back by included: an
 * id it does not name is left out.
 *
 * `named` are the commitments the gesture names itself, such as the one an income
 * is received for: all are held in one order. One that is missing or someone
 * else's is left out, and refused by what reads it next.
 */
export async function holdPaidBy(
  tx: Executor,
  userId: string,
  movementIds: readonly (string | null | undefined)[],
  on: CalendarDate,
  named: readonly (string | null | undefined)[] = [],
): Promise<void> {
  const ids = movementIds.filter((id) => typeof id === 'string')
  const own = named.filter((id) => typeof id === 'string')
  if (ids.length + own.length === 0) return
  const paid = await tx<{ id: string }[]>`
    select c.id from commitments.commitment c
    where c.user_id = ${userId}
      and (c.id = any(${own})
           or c.id in (select commitment_id from commitments.payment where movement_id = any(${ids})))
    order by c.id
  `
  for (const { id } of paid) await holdCommitment(tx, userId, id, on)
}

/**
 * The financing a movement paid an installment of, null when it paid none. The
 * installment is held until the transaction ends: what others may owe of the
 * movement is worked out from the part it is of the total.
 */
export async function financingPaidBy(
  tx: Executor,
  userId: string,
  movementId: string,
  on: CalendarDate,
): Promise<Commitment | null> {
  const [paid] = await tx<{ commitmentId: string }[]>`
    select i.commitment_id from commitments.financing_installment i
    join commitments.commitment c on c.id = i.commitment_id
    where i.movement_id = ${movementId} and c.user_id = ${userId}
    for update of i
  `
  return paid ? await commitmentOf(tx, userId, paid.commitmentId, on) : null
}

/**
 * The commitment each of these movements paid, by movement; one that paid none,
 * or a commitment of someone else, is left out. It holds nothing: a reading that
 * starts from movements finds here the commitments to give to `occurrencesOf`.
 * One query, however many there are.
 */
export async function commitmentsPaidBy(
  sql: Executor,
  userId: string,
  movementIds: readonly string[],
): Promise<Map<string, string>> {
  const paid = await sql<{ movementId: string; commitmentId: string }[]>`
    select p.movement_id, p.commitment_id
    from commitments.payment p
    join commitments.commitment c on c.id = p.commitment_id
    where c.user_id = ${userId} and p.movement_id = any(${[...movementIds]})
  `
  return new Map(paid.map(({ movementId, commitmentId }) => [movementId, commitmentId]))
}

/** A commitment with all that paid it: what money received for it, or owed on it, is worked out from. */
export interface Engaged {
  id: string
  kind: CommitmentKind
  direction: Direction
  /** Financing only: what its installments add up to. */
  totalAmount: string | null
  /** The day it was cancelled, or the last day of the schedule of a financing paid off. */
  endedOn: CalendarDate | null
  /** The movements that paid it, with the place in the contract of the installment each settled; null without one. */
  occurrences: { movementId: string; position: number | null }[]
}

/**
 * These commitments with all that paid them, by id; what is missing or someone
 * else's is left out. The occurrences are in the order of the contract, which
 * is not the order they were paid in. Two queries, however many there are.
 */
export async function occurrencesOf(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, Engaged>> {
  const rows = await sql<Omit<Engaged, 'occurrences'>[]>`
    select c.id, c.kind, c.direction, c.total_amount,
           case when c.kind = 'financing' then settled.settled_on else c.cancelled_on end as ended_on
    from commitments.commitment c
    left join lateral (${settledOn(sql)}) settled on true
    where c.user_id = ${userId} and c.id = any(${[...ids]})
  `
  const engaged = new Map(rows.map((row): [string, Engaged] => [row.id, { ...row, occurrences: [] }]))
  const paid = await sql<{ commitmentId: string; movementId: string; position: number | null }[]>`
    select p.commitment_id, p.movement_id, i.position
    from commitments.payment p
    left join commitments.financing_installment i on i.movement_id = p.movement_id
    where p.commitment_id = any(${[...engaged.keys()]})
    order by i.position, p.movement_id
  `
  for (const { commitmentId, movementId, position } of paid)
    engaged.get(commitmentId)!.occurrences.push({ movementId, position })
  return engaged
}

/**
 * Brings the installment a movement settled in line with it, once the movement
 * is corrected: what left the account, and the day it left, or the day of the
 * purchase with a deferred card. The financing follows its schedule.
 *
 * A schedule is written in the currency of its commitment, which is what was
 * paid on the movement and not its value in euros. A movement corrected into
 * another currency leaves it as it is, rather than write one unit for another.
 */
export async function realignInstallment(
  tx: Executor,
  userId: string,
  movement: LedgerMovement,
): Promise<void> {
  const amount = movement.originalAmount ?? movement.amount
  const paidOn = movement.purchasedOn ?? movement.happenedOn
  const [realigned] = await tx<{ commitmentId: string }[]>`
    update commitments.financing_installment i
    set amount = ${amount}, due_on = ${paidOn}, updated_at = now()
    from commitments.commitment c
    where i.movement_id = ${movement.id} and c.id = i.commitment_id and c.user_id = ${userId}
      and c.currency = ${movement.originalCurrency ?? 'EUR'}
      and (i.amount, i.due_on) is distinct from (${amount}::numeric, ${paidOn}::date)
    returning i.commitment_id
  `
  if (realigned) await resyncFinancing(tx, realigned.commitmentId)
}

/**
 * Undoes what a movement paid, before the ledger deletes it: the installment it
 * settled is due again, on the day and for the amount it was paid, and the
 * financing counts it as such. An occurrence of a subscription or of a plan
 * does not come back. Nothing when the movement paid no commitment.
 */
export async function releaseMovement(tx: Executor, userId: string, movementId: string): Promise<void> {
  const [freed] = await tx<{ commitmentId: string }[]>`
    update commitments.financing_installment i
    set movement_id = null, updated_at = now()
    from commitments.commitment c
    where i.movement_id = ${movementId} and c.id = i.commitment_id and c.user_id = ${userId}
    returning i.commitment_id
  `
  await tx`
    delete from commitments.payment p using commitments.commitment c
    where p.movement_id = ${movementId} and c.id = p.commitment_id and c.user_id = ${userId}
  `
  if (freed) await resyncFinancing(tx, freed.commitmentId)
}
