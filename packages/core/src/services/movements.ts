import { declareMovement, type MovementInput, type RateLookup } from '@abacus/ledger'
import { type CalendarDate, decimalText } from '@abacus/platform'
import { compact, type Executor } from '../db/client.ts'
import { getMovement } from '../db/datasources/movements.ts'
import { throughModule } from '../domain/errors.ts'
import type { Movement } from '../domain/types.ts'
import { NO_RATES } from './fx.ts'
import { linkOthers } from './movementLinks.ts'

/** What an activity writes in the ledger: the income that pays an invoice, the expense that settles a due date. */
export interface DeclareMovementInput {
  happenedOn: string
  /** In `currency`: euros unless another code says what was actually paid. */
  amount: number
  currency?: string | undefined
  sourceAccountId?: string | undefined
  sourceActorId?: string | undefined
  targetAccountId?: string | undefined
  targetActorId?: string | undefined
  categoryId?: string | undefined
  note?: string | undefined
  activityId: string
  /** The invoice this income pays, in full or in part. */
  invoiceId?: string | undefined
}

/**
 * Declares a movement inside the transaction of its caller: the ledger writes it,
 * then it is tied to the activity and to the invoice. What it converts at was read
 * before that transaction opened (see writeAtRates).
 */
export async function declareMovementIn(
  tx: Executor,
  userId: string,
  { activityId, invoiceId, happenedOn, amount, ...money }: DeclareMovementInput,
  rates: RateLookup = NO_RATES,
): Promise<Movement> {
  const said = { ...money, happenedOn: happenedOn as CalendarDate, amount: decimalText(amount) }
  const movement = await throughModule(() =>
    declareMovement(tx, userId, compact(said) as MovementInput, rates),
  )
  await linkOthers(tx, userId, movement, { activityId, invoiceId })
  return (await getMovement(tx, userId, movement.id))!
}
