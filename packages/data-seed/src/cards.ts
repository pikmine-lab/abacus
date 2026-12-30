import { cardStatements, contextFor, createCard, validateStatement } from '@abacus/application'
import { addPeriod } from '@abacus/core/domain/period'
import { daysAgo, TODAY } from './calendar.ts'
import type { Ledger } from './ledger.ts'

/**
 * A deferred card on the current account, which is where most daily spending
 * goes, and an immediate one on the business account. The business card
 * expires next month, so the screen that reminds what to move onto a renewed
 * card has something to say.
 */
export async function cards(userId: string, { accounts }: Ledger) {
  const context = await contextFor(userId)
  const deferred = await createCard(context, {
    name: 'Carte Visa',
    accountId: accounts.checking,
    expiryMonth: addPeriod(TODAY, 'year', 2).slice(0, 7),
    debitMode: 'deferred',
    statementDay: 25,
    statementShift: 'none',
    debitDay: 31,
    debitShift: 'previous',
  })
  const business = await createCard(context, {
    name: 'Carte pro',
    accountId: accounts.business,
    expiryMonth: addPeriod(TODAY, 'month', 1).slice(0, 7),
    debitMode: 'immediate',
  })
  return { deferred: deferred.id, business: business.id }
}

export type Cards = Awaited<ReturnType<typeof cards>>

/**
 * States the debit of every statement the bank has taken, as the person does
 * when the statement shows on the account. The last few days are left alone:
 * a statement debited this week still waits for its validation, which is the
 * state the card screen exists to show.
 */
export async function validateStatements(userId: string, { deferred }: Cards): Promise<void> {
  const context = await contextFor(userId)
  const { statements } = await cardStatements(context, { cardId: deferred })
  for (const statement of statements)
    if (statement.debitedOn === null && statement.dueOn <= daysAgo(4))
      await validateStatement(context, { id: statement.id, debitedOn: statement.dueOn })
}
