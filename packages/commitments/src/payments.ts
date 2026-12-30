import type { CalendarDate } from '@abacus/kernel'
import type { LedgerMovement } from '@abacus/ledger'
import { type Executor, Refusal } from '@abacus/platform'
import { type Commitment, commitmentOf, holdCommitment, resyncFinancing } from './rows.ts'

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
 * ascending id; nothing when they paid none. The movements are all those the
 * gesture is about, what one of them pays back or is paid back by included: an
 * id it does not name is left out.
 */
export async function holdPaidBy(
  tx: Executor,
  userId: string,
  movementIds: readonly (string | null | undefined)[],
  on: CalendarDate,
): Promise<void> {
  const ids = movementIds.filter((id) => typeof id === 'string')
  if (ids.length === 0) return
  const paid = await tx<{ id: string }[]>`
    select c.id from commitments.commitment c
    where c.user_id = ${userId}
      and c.id in (select commitment_id from commitments.payment where movement_id in ${tx(ids)})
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
