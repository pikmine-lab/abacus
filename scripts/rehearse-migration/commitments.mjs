// What the commitment screens compute, commitment by commitment, in one shape
// whichever version reads it. A version that has the entries of the commitments
// is read through them, one from before them through the service of
// `packages/core`: what its own interfaces end up calling.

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

/** The figures of these keys, read by `amountOf`. */
const figures = (row, keys, amountOf) =>
  Object.fromEntries(keys.map((key) => [key, decimal(amountOf(row[key]))]))

/** What money received pays of a commitment, both versions naming its parts alike. */
function moneyOf({ reserve, coverage }, amountOf) {
  const covered = (part) => figures(part, ['covered', 'ahead'], amountOf)
  return {
    reserve: reserve && {
      ...figures(reserve, ['received', 'drawn', 'remaining'], amountOf),
      releasedOn: reserve.releasedOn,
    },
    coverage: coverage && {
      ...covered(coverage),
      refunds: coverage.refunds && covered(coverage.refunds),
    },
  }
}

/** No source is asked: a foreign amount reads the last rate the copy holds. */
const noHistory = async () => []

async function readByService(service, { userId, today }) {
  const pendingOf = pendingById(
    (await service.pendingOccurrencesOn(userId, today, today)).map(({ commitment, ...occurrence }) => ({
      ...occurrence,
      id: commitment.id,
    })),
  )
  const listed = await service.listCommitmentsWithProgress(userId, false, noHistory)
  return listed.map((commitment) => {
    const { id, progress, reserve, nextDueOn } = commitment
    return {
      id,
      pending: pendingOf(id),
      monthly: decimal(service.monthlyEquivalentEur(commitment)),
      expectedBack: decimal(service.monthlyExpectedRefundEur(commitment)),
      progress: progress && {
        paid: progress.paidInstallments,
        paidTotal: decimal(progress.paidTotal),
        remainingDue: decimal(progress.remainingDue),
        nextDueOn,
        amount: decimal(commitment.amount),
      },
      ...moneyOf({ reserve, coverage: progress?.coverage ?? null }, (amount) => amount),
      listed: listedOf(commitment),
    }
  })
}

/**
 * The oldest line still due of a schedule, when it is not the first one still
 * due in the order of the contract: the only case where the entries may say
 * another line falls next than the service did.
 */
function oldestOutOfOrder(installments) {
  const due = installments.filter(({ movementId }) => movementId === null)
  const [oldest] = due.toSorted((a, b) => a.dueOn.localeCompare(b.dueOn) || a.position - b.position)
  return oldest === due[0] ? null : { dueOn: oldest.dueOn, amount: decimal(oldest.amount.amount) }
}

/** What is owed of the total of a financing, and the movements that settled a line of it. */
const purchaseOf = ({ totalAmount, shares }, installments) => ({
  total: decimal(totalAmount.amount),
  claims: shares
    .filter(({ perOccurrence }) => !perOccurrence)
    .map(({ id, amount }) => ({ id, amount: decimal(amount.amount) })),
  lines: installments.flatMap(({ movementId }) => movementId ?? []),
})

async function readByEntries({ commitments, financingSchedule }, context) {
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
      ...moneyOf(commitment, ({ amount }) => amount),
      listed: listedOf(commitment),
      oldestDue: oldestOutOfOrder(schedule.installments),
      purchase: kind === 'financing' ? purchaseOf(commitment, schedule.installments) : null,
    })
  }
  return read
}

/** Reads the commitments of a person as this version does. `load` imports one of its modules. */
export async function commitmentsReader(application, load) {
  if (application.commitments) return (context) => readByEntries(application, context)
  const service = await load('packages/core/src/services/commitments.ts')
  return (context) => readByService(service, context)
}
