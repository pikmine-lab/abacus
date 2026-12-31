import type {
  CommitmentReserve,
  FinancingCoverage,
  ShareInstallment,
  ShareState,
} from '../../domain/types.ts'
import type { Executor } from '../client.ts'

/** What came back on a share: the refunds pointing at it, ghosts included. */
function state(tx: Executor) {
  return tx`s.*, coalesce(r.total, 0)::numeric(14,2) as refunded, r.last_on as last_refunded_on`
}

function refundsOf(tx: Executor) {
  return tx`
    left join lateral (
      select sum(amount) as total, max(happened_on) as last_on
      from movement r where r.refunds_share_id = s.id
    ) r on true
  `
}

export async function sharesOfMovements(tx: Executor, movementIds: string[]): Promise<ShareState[]> {
  if (movementIds.length === 0) return []
  return await tx<ShareState[]>`
    select ${state(tx)}
    from advance_share s ${refundsOf(tx)}
    where s.movement_id in ${tx(movementIds)}
    order by s.created_at, s.id
  `
}

export async function sharesOfCommitments(tx: Executor, commitmentIds: string[]): Promise<ShareState[]> {
  if (commitmentIds.length === 0) return []
  return await tx<ShareState[]>`
    select ${state(tx)}
    from advance_share s ${refundsOf(tx)}
    where s.commitment_id in ${tx(commitmentIds)}
    order by s.created_at, s.id
  `
}

export async function installmentsOfShares(tx: Executor, shareIds: string[]): Promise<ShareInstallment[]> {
  if (shareIds.length === 0) return []
  return await tx<ShareInstallment[]>`
    select * from advance_share_installment
    where share_id in ${tx(shareIds)}
    order by share_id, position
  `
}

/** The reserves of some commitments: only those an income was received for have one. */
export async function reservesOf(tx: Executor, commitmentIds: string[]): Promise<CommitmentReserve[]> {
  if (commitmentIds.length === 0) return []
  return await tx<CommitmentReserve[]>`
    select commitment_id, received, drawn, remaining, released_on
    from commitment_reserve where commitment_id in ${tx(commitmentIds)}
  `
}

/** What covers some financings: only those claimed on their total or with a reserve have a row. */
export async function coveragesOf(tx: Executor, commitmentIds: string[]): Promise<FinancingCoverage[]> {
  if (commitmentIds.length === 0) return []
  return await tx<FinancingCoverage[]>`
    select commitment_id, refunds_covered, refunds_ahead, covered, ahead
    from financing_coverage where commitment_id in ${tx(commitmentIds)}
  `
}
