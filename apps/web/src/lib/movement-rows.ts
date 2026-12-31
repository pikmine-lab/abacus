import {
  accounts as accountsOf,
  type Context,
  cards as cardsOf,
  categories as categoriesOf,
  commitmentNames,
  listActors,
  movements as movementsOf,
} from '@abacus/application'
import type { MovementKind } from '@abacus/application/vocabulary'
import { refundLabels } from '@/lib/advance-data'

type MovementInput = Parameters<typeof movementsOf>[1]

/** A movement as the application layer reads it, with its links. */
export type MovementRead = Awaited<ReturnType<typeof movementsOf>>['movements'][number]

/** What a list of movements is narrowed to, and its order: the same for all its pages. */
export type MovementSelection = Omit<MovementInput, 'after' | 'limit' | 'totals'>

interface Named {
  id: string
  name: string
}

/** What the names of a row are found in. */
interface Names {
  accounts: Named[]
  actors: Named[]
  categories: Named[]
  cards: Named[]
}

/**
 * A movement as a list shows it, everything it is tied to named. Amounts are
 * the decimal strings of the ledger, in euros except `original`, and the days
 * and months are left for the list to write in the language it speaks.
 */
export interface MovementRow {
  id: string
  kind: MovementKind
  /** The actor, or the two accounts of a transfer. */
  counterparty: string
  /** Null on a transfer, whose counterparty names both. */
  account: string | null
  category: string | null
  card: Named | null
  happenedOn: string
  purchasedOn: string | null
  awaitingDebit: boolean
  /** YYYY-MM. */
  accrualMonth: string | null
  amount: string
  original: { amount: string; currency: string } | null
  /** Who owes what of an advance; empty on anything else. */
  shares: {
    debtor: string
    amount: string
    refunded: string
    state: MovementRead['shares'][number]['state']
    lastRefundedOn: string | null
  }[]
  /** What an occurrence drew from money received ahead. */
  drawn: string | null
  /** What a refund pays back, named. */
  paysBack: string | null
  /** The commitment an income was received for, named. */
  receivedFor: string | null
  note: string | null
  ghost: boolean
}

/** What the incomes among these movements pay back or were received for: two reads at most, however many there are. */
async function tiedTo(context: Context, movements: MovementRead[]) {
  const ids = [...new Set(movements.flatMap((m) => m.refundsMovementId ?? []))]
  const [expenses, commitments] = await Promise.all([
    ids.length > 0 ? movementsOf(context, { ids, limit: ids.length }).then((read) => read.movements) : [],
    movements.some((m) => m.refundsCommitmentId ?? m.reservesCommitmentId)
      ? commitmentNames(context, {}).then((read) => read.commitments)
      : [],
  ])
  return { expenses, commitments }
}

export async function movementRows(
  context: Context,
  movements: MovementRead[],
  names: Names,
): Promise<MovementRow[]> {
  const named = (among: Named[]) => {
    const byId = new Map(among.map(({ id, name }) => [id, name]))
    return (id: string | null) => (id === null ? undefined : byId.get(id))
  }
  const [account, actor, category, card] = [
    named(names.accounts),
    named(names.actors),
    named(names.categories),
    named(names.cards),
  ]
  const actorName = new Map(names.actors.map((a) => [a.id, a.name]))
  const labels = await refundLabels(movements, await tiedTo(context, movements), actorName)
  return movements.map((m) => {
    const isTransfer = m.kind === 'transfer'
    const isIncome = m.kind === 'income'
    return {
      id: m.id,
      kind: m.kind,
      counterparty: isTransfer
        ? `${account(m.sourceAccountId) ?? '?'} → ${account(m.targetAccountId) ?? '?'}`
        : (actor(isIncome ? m.sourceActorId : m.targetActorId) ?? '?'),
      account: isTransfer ? null : (account(isIncome ? m.targetAccountId : m.sourceAccountId) ?? '?'),
      category: category(m.categoryId) ?? null,
      card: m.cardId ? { id: m.cardId, name: card(m.cardId) ?? '' } : null,
      happenedOn: m.happenedOn,
      purchasedOn: m.purchasedOn,
      awaitingDebit: m.awaitingDebit,
      accrualMonth: m.accrualMonth,
      amount: m.amount.amount,
      original: m.original,
      shares: m.shares.map((share) => ({
        debtor: actor(share.debtorActorId) ?? '?',
        amount: share.amount.amount,
        refunded: share.refunded.amount,
        state: share.state,
        lastRefundedOn: share.lastRefundedOn,
      })),
      drawn: m.drawn?.amount ?? null,
      paysBack: (m.refundsShareId && labels.get(m.refundsShareId)) || null,
      receivedFor: (m.reservesCommitmentId && labels.get(m.reservesCommitmentId)) || null,
      note: m.note,
      ghost: m.ghost,
    }
  })
}

/** One page of a selection, as the lists show it. Refuses what the `movements` entry refuses. */
export async function movementPage(context: Context, input: MovementInput) {
  const { movements, next } = await movementsOf(context, input)
  const [accounts, { actors }, categories, cards] = await Promise.all([
    accountsOf(context, {}),
    listActors(context, {}),
    categoriesOf(context, {}),
    cardsOf(context, {}),
  ])
  return {
    rows: await movementRows(context, movements, { accounts, actors, categories, cards }),
    next,
  }
}
