// What came back on each movement and what is still owed, in one shape
// whichever version reads it. The movements go through their entry, which both
// versions have. The claims go through theirs once a version has it, and
// through the service of `packages/core` before.

import { isDeepStrictEqual } from 'node:util'

/** A figure as Postgres writes it, whether a version gives a number or a text. */
const decimal = (amount) => Number(amount).toFixed(2)

/** The most the entry gives at once. */
const PAGE = 500
/** Every row of a list that is cut at a number of them. */
const ALL = 2 ** 31 - 1

const shareOf = ({ id, debtorActorId, amount, refunded, state, lastRefundedOn }) => ({
  id,
  debtorActorId,
  amount: decimal(amount.amount),
  refunded: decimal(refunded.amount),
  state,
  lastRefundedOn,
})

const returnedOf = (movement) => ({
  refunded: movement.refunded && decimal(movement.refunded.amount),
  drawn: movement.drawn && decimal(movement.drawn.amount),
  lastRefundedOn: movement.lastRefundedOn,
  claimState: movement.claimState,
  refundsMovementId: movement.refundsMovementId,
  refundsCommitmentId: movement.refundsCommitmentId,
  shares: movement.shares.map(shareOf),
})

/** What the list says of a movement that nothing came back on, and that pays nothing back. */
export const NOTHING_RETURNED = {
  refunded: null,
  drawn: null,
  lastRefundedOn: null,
  claimState: null,
  refundsMovementId: null,
  refundsCommitmentId: null,
  shares: [],
}

/** A payment of a commitment, or an income that pays back a share or was received for a commitment. */
const linkedOf = ({ amount, kind, ghost, refundsShareId, reservesCommitmentId }) => ({
  amount: decimal(amount.amount),
  kind,
  ghost,
  share: refundsShareId,
  funds: reservesCommitmentId,
})

/**
 * What the list says, by movement: what came back in `returned`, where a
 * movement it says nothing of is left out, and in `linked` those that money
 * goes to or comes from, to work out who it should reach.
 */
export async function readMovements(application, context) {
  const [returned, linked] = [{}, {}]
  let after
  do {
    const page = await application.movements(context, { limit: PAGE, ...(after && { after }) })
    for (const movement of page.movements) {
      const figures = returnedOf(movement)
      if (!isDeepStrictEqual(figures, NOTHING_RETURNED)) returned[movement.id] = figures
      if (movement.commitmentId ?? movement.refundsShareId ?? movement.reservesCommitmentId)
        linked[movement.id] = linkedOf(movement)
    }
    after = page.next
  } while (after)
  return { returned, linked }
}

/**
 * What the analyses count of each movement, by its id. Of an expense, what it
 * costs once what came back is deducted: the list does not say what a claim on a
 * whole purchase covers of each payment. Of an income, what was earned, or what a
 * commitment that ended gives back of it: the months only say what all of them
 * got back together.
 */
export async function readNets(reports, userId, { from, to }) {
  const nets = {}
  for (const kind of ['expense', 'income']) {
    const { movements } = await reports.flowMovements(userId, from, to, kind, 'cash', {}, ALL)
    for (const { id, net } of movements) nets[id] = net
  }
  return nets
}

const claimByService = ({ share, movement, commitment, plan, ...claim }) => ({
  id: share.id,
  debtorActorId: share.debtorActorId,
  amount: decimal(share.amount),
  refunded: decimal(share.refunded),
  remaining: decimal(claim.remaining),
  lastRefundedOn: share.lastRefundedOn,
  accountId: claim.accountId,
  movementId: movement?.id ?? null,
  commitmentId: commitment?.id ?? null,
  plan: plan.map(({ dueOn, amount }) => ({ dueOn, amount: decimal(amount) })),
  nextDue: claim.nextDueOn && { dueOn: claim.nextDueOn, amount: decimal(claim.nextDueAmount) },
  late: decimal(claim.lateAmount),
})

const claimByEntry = ({ movement, commitment, plan, nextDue, late, ...claim }) => ({
  id: claim.id,
  debtorActorId: claim.debtorActorId,
  amount: decimal(claim.amount.amount),
  refunded: decimal(claim.refunded.amount),
  remaining: decimal(claim.remaining.amount),
  lastRefundedOn: claim.lastRefundedOn,
  accountId: claim.accountId,
  movementId: movement?.id ?? null,
  commitmentId: commitment?.id ?? null,
  plan: plan.map(({ dueOn, amount }) => ({ dueOn, amount: decimal(amount.amount) })),
  nextDue: nextDue && { dueOn: nextDue.dueOn, amount: decimal(nextDue.amount.amount) },
  late: decimal(late?.amount ?? 0),
})

/** Reads the claims a person still awaits as this version does, in its order. `load` imports one of its modules. */
export async function claimsReader(application, load) {
  if (application.openClaims)
    return async (context) => (await application.openClaims(context, {})).claims.map(claimByEntry)
  const service = await load('packages/core/src/services/advances.ts')
  return async ({ userId, today }) => (await service.openClaims(userId, today)).map(claimByService)
}
