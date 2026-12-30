import {
  confirmStatement as confirmLedgerStatement,
  createCard as createLedgerCard,
  deleteCard as deleteLedgerCard,
  editCard as editLedgerCard,
  type CardInput as LedgerCardInput,
  cardStatements as ledgerCardStatements,
  listCards as listLedgerCards,
} from '@abacus/ledger'
import type { CalendarDate } from '@abacus/platform'
import { compact, db } from '../db/client.ts'
import { commitmentsOnCard, type StatementWithTotal } from '../db/datasources/cards.ts'
import { throughModule } from '../domain/errors.ts'
import type { Card, DayShift, DebitMode } from '../domain/types.ts'
import { currentDayOf } from './day.ts'

/**
 * The payment cards, kept by the ledger (see its cards.ts and statements.ts).
 * What is added here is what the ledger cannot know: the subscriptions and
 * financings billed to a card, which hold it in place as its movements do.
 */
export interface CardInput {
  name: string
  accountId: string
  /** "YYYY-MM", the month printed on the card. */
  expiryMonth: string
  debitMode: DebitMode
  /** Deferred only: days of the month (31 reads "end of month") and their way off a weekend. */
  statementDay?: number
  statementShift?: DayShift
  debitDay?: number
  debitShift?: DayShift
}

export async function createCard(userId: string, input: CardInput): Promise<Card> {
  return await throughModule(() =>
    db().begin((tx) => createLedgerCard(tx, userId, compact(input) as LedgerCardInput)),
  )
}

export { commitmentsOnCard, type StatementWithTotal }

export type CardWithStatements = Card & {
  /** The statements with no debit day stated yet, oldest cycle first. */
  pending: StatementWithTotal[]
}

/** The cards, by name, each with its statements still waiting for their debit day. */
export async function listCards(userId: string): Promise<CardWithStatements[]> {
  return await listLedgerCards(db(), userId, (await currentDayOf(userId)) as CalendarDate)
}

/** Every statement of a card, most recent cycle first: what its history panel shows and repairs. */
export async function cardStatements(userId: string, cardId: string): Promise<StatementWithTotal[]> {
  return await ledgerCardStatements(db(), userId, cardId)
}

/** States the day the bank debited a statement, or takes it back to waiting with null. */
export async function confirmStatement(
  userId: string,
  statementId: string,
  debitedOn: string | null,
): Promise<StatementWithTotal> {
  return await throughModule(() =>
    db().begin(async (tx) =>
      confirmLedgerStatement(
        tx,
        userId,
        statementId,
        debitedOn as CalendarDate | null,
        (await currentDayOf(userId, tx)) as CalendarDate,
      ),
    ),
  )
}

/** Fields a correction may touch; anything absent keeps its current value. */
export type CardEdit = Partial<CardInput>

/** Corrects a card. Its account only changes while no movement and no commitment names it. */
export async function editCard(userId: string, id: string, input: CardEdit): Promise<Card> {
  return await throughModule(() =>
    db().begin(async (tx) =>
      editLedgerCard(tx, userId, id, compact(input), { commitments: await commitmentsOnCard(tx, id) }),
    ),
  )
}

/** Removes a card no movement and no commitment names. */
export async function deleteCard(userId: string, id: string): Promise<void> {
  await throughModule(() =>
    db().begin(async (tx) =>
      deleteLedgerCard(tx, userId, id, { commitments: await commitmentsOnCard(tx, id) }),
    ),
  )
}
