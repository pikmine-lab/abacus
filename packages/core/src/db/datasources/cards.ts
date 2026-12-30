import type { Card, CardStatement } from '../../domain/types.ts'
import type { Executor } from '../client.ts'

export async function getCard(tx: Executor, userId: string, id: string): Promise<Card | undefined> {
  const [card] = await tx<Card[]>`select * from card where user_id = ${userId} and id = ${id}`
  return card
}

/** How many subscriptions and financings are billed to a card. */
export async function commitmentsOnCard(tx: Executor, cardId: string): Promise<number> {
  const [row] = await tx<[{ count: number }]>`
    select count(*)::int as count from commitment where card_id = ${cardId}
  `
  return row.count
}

/** A statement and what its purchases add up to: what the bank takes, net of refunds. */
export type StatementWithTotal = CardStatement & { amount: string; purchases: number }
