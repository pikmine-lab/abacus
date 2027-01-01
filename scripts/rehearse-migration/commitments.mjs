// What the commitment screens compute, commitment by commitment, through the
// entries that both versions have.

/** A figure as Postgres writes it, whether a version gives a number or a text. */
const decimal = (amount) => Number(amount).toFixed(2)

/** The occurrences of each commitment. Two of one day come in no order that means anything. */
function pendingById(occurrences) {
  const pending = new Map()
  for (const { id, dueOn, amount, accountId, ahead } of occurrences)
    pending.set(id, [...(pending.get(id) ?? []), [dueOn, decimal(amount), accountId, ahead].join(' ')])
  return (id) => (pending.get(id) ?? []).sort()
}

/**
 * What a list says of a commitment besides its figures: most of it is computed
 * on read, so the comparison of stored rows does not cover it.
 */
const listedOf = (commitment) => ({
  nextDueOn: commitment.nextDueOn,
  accountId: commitment.accountId,
  nextAccountMove: commitment.nextAccountMove,
  cancelledOn: commitment.cancelledOn,
  settledOn: commitment.settledOn,
  cardId: commitment.cardId,
  assetId: commitment.assetId,
  targetAccountId: commitment.targetAccountId,
})

const figures = (row, keys) => Object.fromEntries(keys.map((key) => [key, decimal(row[key].amount)]))

/** What money received pays of a commitment. */
function moneyOf({ reserve, coverage }) {
  const covered = (part) => figures(part, ['covered', 'ahead'])
  return {
    reserve: reserve && {
      ...figures(reserve, ['received', 'drawn', 'remaining']),
      releasedOn: reserve.releasedOn,
    },
    coverage: coverage && {
      ...covered(coverage),
      refunds: coverage.refunds && covered(coverage.refunds),
    },
  }
}

/** What is owed of the total of a financing, and the movements that settled a line of it. */
const purchaseOf = ({ totalAmount, shares }, installments) => ({
  total: decimal(totalAmount.amount),
  claims: shares
    .filter(({ perOccurrence }) => !perOccurrence)
    .map(({ id, amount }) => ({ id, amount: decimal(amount.amount) })),
  lines: installments.flatMap(({ movementId }) => movementId ?? []),
})

/** Reads the commitments of a person as this version does. */
export async function readCommitments({ commitments, financingSchedule }, context) {
  const { commitments: listed, pending } = await commitments(context, { activeOnly: false })
  const pendingOf = pendingById(
    pending.map(({ commitmentId, amount, ...occurrence }) => ({
      ...occurrence,
      id: commitmentId,
      amount: amount.amount,
    })),
  )
  const read = []
  for (const commitment of listed) {
    const { id, kind, progress, nextDueOn, amount } = commitment
    const schedule = kind === 'financing' ? await financingSchedule(context, { id }) : { installments: [] }
    read.push({
      id,
      pending: pendingOf(id),
      // What has no rate counts for nothing in a total.
      monthly: decimal(commitment.monthlyEur?.amount ?? 0),
      expectedBack: decimal(commitment.monthlyExpectedBack?.amount ?? 0),
      progress: progress && {
        paid: progress.paid,
        paidTotal: decimal(progress.paidAmount.amount),
        remainingDue: decimal(progress.remainingDue.amount),
        nextDueOn,
        amount: decimal(amount.amount),
      },
      ...moneyOf(commitment),
      listed: listedOf(commitment),
      purchase: kind === 'financing' ? purchaseOf(commitment, schedule.installments) : null,
    })
  }
  return read
}
