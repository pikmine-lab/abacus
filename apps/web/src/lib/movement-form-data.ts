import type { Activity } from '@abacus/core/domain'
import type { CardChoice } from '@/components/card-forms'
import type { MovementDraft } from '@/components/movement-form'
import type { MovementRead } from '@/lib/movement-rows'

/**
 * What the movement panel offers, shared by every page that declares or
 * corrects a movement: the ledger and a card's own page correct the same
 * movements, with the same choices.
 */
export function movementFormOptions({
  accounts,
  actors,
  categories,
  activities,
  cards,
}: {
  accounts: { id: string; name: string; closedOn: string | null }[]
  actors: { id: string; name: string }[]
  categories: { id: string; name: string }[]
  activities: Activity[]
  cards: CardChoice[]
}) {
  return {
    accounts: accounts.filter((a) => !a.closedOn).map((a) => ({ id: a.id, name: a.name })),
    actors: actors.map((a) => ({ id: a.id, name: a.name })),
    categories: categories.map((c) => ({ id: c.id, name: c.name })),
    // Only a business activity registered for VAT reclaims any, and only
    // there does an expense say how much of it was VAT.
    activities: activities.map((a) => ({
      id: a.id,
      name: a.name,
      vatRegistered: a.kind === 'business' && a.vatRegistered,
      defaultVatRate: a.defaultVatRate === null ? undefined : Number(a.defaultVatRate),
    })),
    cards: cardChoices(cards),
  }
}

/** The cards as a form paying with one needs them: whose account, and when it debits. */
export function cardChoices(cards: CardChoice[]): CardChoice[] {
  return cards.map((c) => ({
    id: c.id,
    name: c.name,
    accountId: c.accountId,
    debitMode: c.debitMode,
    statementDay: c.statementDay,
    statementShift: c.statementShift,
    debitDay: c.debitDay,
    debitShift: c.debitShift,
  }))
}

/**
 * A declared movement, flattened for the correction panel. `refundLabels`
 * names what each share a refund pays back was advanced on, by share.
 */
export function movementDraft(
  m: MovementRead,
  actorName: Map<string, string>,
  refundLabels: Map<string, string> = new Map(),
): MovementDraft {
  const isTransfer = m.kind === 'transfer'
  const isIncome = m.kind === 'income'
  return {
    id: m.id,
    type: m.kind,
    // The day the person knows: a deferred card derives its debit from it.
    happenedOn: m.purchasedOn ?? m.happenedOn,
    cardId: m.cardId ?? undefined,
    amount: Number(m.amount.amount).toFixed(2),
    originalAmount: m.original ? Number(m.original.amount).toFixed(2) : undefined,
    originalCurrency: m.original?.currency,
    accountId: (isIncome ? m.targetAccountId : m.sourceAccountId) ?? '',
    toAccountId: isTransfer ? (m.targetAccountId ?? undefined) : undefined,
    actorName: isTransfer ? undefined : actorName.get((isIncome ? m.sourceActorId : m.targetActorId)!),
    categoryId: m.categoryId ?? undefined,
    activityId: m.activityId ?? undefined,
    note: m.note ?? undefined,
    accrualMonth: m.accrualMonth ?? undefined,
    ghost: m.ghost,
    // Absent on what is no advance, where an empty list would be one without a debtor.
    shares:
      m.claimState === null
        ? undefined
        : m.shares.map((share) => ({
            id: share.id,
            debtor: actorName.get(share.debtorActorId) ?? '',
            amount: Number(share.amount.amount),
            refunded: Number(share.refunded.amount),
            lastRefundedOn: share.lastRefundedOn ?? undefined,
          })),
    refundsLabel: m.refundsShareId ? (refundLabels.get(m.refundsShareId) ?? '') : undefined,
    reserveLabel: m.reservesCommitmentId ? (refundLabels.get(m.reservesCommitmentId) ?? '') : undefined,
    vatAmount: m.vat ? Number(m.vat.amount).toFixed(2) : undefined,
    origin: m.commitmentId ? 'commitment' : m.balanceCheckId ? 'balanceCheck' : undefined,
  }
}
