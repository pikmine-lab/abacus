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

/**
 * The statement of a cycle, created when it is the cycle's first purchase. The
 * expected debit follows the schedule as long as nothing was stated, so a
 * corrected schedule moves it; a stated one is left as the bank said.
 */
export async function statementFor(
  tx: Executor,
  cardId: string,
  cycle: { cutOffOn: string; dueOn: string },
): Promise<CardStatement> {
  const [statement] = await tx<CardStatement[]>`
    insert into card_statement (card_id, cut_off_on, due_on)
    values (${cardId}, ${cycle.cutOffOn}, ${cycle.dueOn})
    on conflict (card_id, cut_off_on) do update
      set due_on = case when card_statement.debited_on is null then excluded.due_on else card_statement.due_on end
    returning id, card_id, cut_off_on, due_on, debited_on
  `
  return statement!
}

/** A statement nothing sits on any more says nothing: it goes. */
export async function dropEmptyStatements(tx: Executor, cardId: string): Promise<void> {
  await tx`
    delete from card_statement s
    where s.card_id = ${cardId}
      and not exists (select 1 from movement m where m.card_statement_id = s.id)
  `
}

/**
 * The condition a balance puts on a movement of alias `m`: a purchase counts
 * once its statement has a debit day, since until then nothing has left the
 * account. Written once, because every balance must leave out the same ones.
 */
export function debitedOnly(tx: Executor, alias: string) {
  return tx`(${tx(alias)}.card_statement_id is null or exists (
    select 1 from card_statement cs
    where cs.id = ${tx(alias)}.card_statement_id and cs.debited_on is not null
  ))`
}
