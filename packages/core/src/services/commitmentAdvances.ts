import { type ListedCommitment, monthlyEquivalent } from '@abacus/commitments'
import { latestRates, toEur } from '@abacus/market'
import type { Executor } from '../db/client.ts'
import { sharesOfCommitments } from '../db/datasources/advances.ts'
import { coveragesOf, reservesOf } from '../db/datasources/commitments.ts'
import type { CommitmentReserve, FinancingCoverage, ShareState } from '../domain/types.ts'

/**
 * What others pay of the commitments of a person: the shares they owe on them,
 * and the money already received for them. The module of the commitments knows
 * nothing of it, so it is read here, next to the list it gives.
 *
 * None of it ever comes off a cost: what is expected back is said beside it, a
 * net only deducting money that has moved.
 */

/** Of the installments, what money received covers of those paid, and what waits for those to come. In euros. */
export interface MoneyCoverage {
  covered: string
  ahead: string
}

export interface CommitmentAdvances {
  /** Who owes what of it, per occurrence or on the total of a financing. */
  shares: ShareState[]
  /**
   * What its shares per occurrence bring back of each one, in euros; null when
   * nobody owes any, or while no rate of its currency was ever stored.
   */
  refundEur: string | null
  /** The same over a month. */
  monthlyRefundEur: string | null
  /** Money received for it, and what its occurrences drew; null when none was. */
  reserve: CommitmentReserve | null
  /**
   * Financing only: what the claims on its total and its reserve cover
   * together, then the claims alone, null when nobody owes any of its total.
   */
  coverage: (MoneyCoverage & { refunds: MoneyCoverage | null }) | null
}

const cents = (amount: string) => Math.round(Number(amount) * 100)
const text = (inCents: number) => (inCents / 100).toFixed(2)

/**
 * What others pay of these commitments, by commitment, and what that brings
 * back a month across those still running. `on` is the day of the person, the
 * one the list was read for: euros are those of the last rate stored by then.
 * Four queries, however many commitments there are.
 */
export async function advancesOn(
  sql: Executor,
  userId: string,
  listed: readonly ListedCommitment[],
  on: string,
): Promise<{ byId: Map<string, CommitmentAdvances>; monthlyExpectedBack: string }> {
  const ids = listed.map((c) => c.id)
  const foreign = [...new Set(listed.map((c) => c.currency).filter((code) => code !== 'EUR'))]
  const [shares, reserves, coverages, rates] = await Promise.all([
    sharesOfCommitments(sql, ids),
    reservesOf(sql, ids),
    coveragesOf(sql, ids),
    latestRates(sql, foreign, on),
  ])
  const sharesBy = Map.groupBy(
    shares.filter((share) => share.userId === userId),
    (share) => share.commitmentId,
  )
  const reserveBy = new Map(reserves.map((reserve) => [reserve.commitmentId, reserve]))
  const coverageBy = new Map(coverages.map((coverage) => [coverage.commitmentId, coverage]))

  const inEuros = (amount: string, currency: string) => {
    if (currency === 'EUR') return amount
    const rate = rates.get(currency)
    return rate ? toEur(Number(amount), rate).toFixed(2) : null
  }
  const byId = new Map(
    listed.map((c): [string, CommitmentAdvances] => {
      const own = sharesBy.get(c.id) ?? []
      const each = own.filter((share) => share.perOccurrence)
      const refund = text(each.reduce((sum, share) => sum + cents(share.amount), 0))
      const refundEur = each.length === 0 ? null : inEuros(refund, c.currency)
      return [
        c.id,
        {
          shares: own,
          refundEur,
          monthlyRefundEur:
            refundEur === null ? null : monthlyEquivalent(refundEur, 'EUR', c.periodUnit, c.periodCount),
          reserve: reserveBy.get(c.id) ?? null,
          coverage: moneyCoverage(coverageBy.get(c.id)),
        },
      ]
    }),
  )
  const expected = listed
    .filter((c) => !c.cancelledOn && !c.settledOn)
    .reduce((sum, c) => sum + cents(byId.get(c.id)?.monthlyRefundEur ?? '0'), 0)
  return { byId, monthlyExpectedBack: text(expected) }
}

function moneyCoverage(row: FinancingCoverage | undefined): CommitmentAdvances['coverage'] {
  if (!row) return null
  const { covered, ahead, refundsCovered, refundsAhead } = row
  return {
    covered,
    ahead,
    refunds: refundsCovered === null ? null : { covered: refundsCovered, ahead: refundsAhead ?? '0.00' },
  }
}
