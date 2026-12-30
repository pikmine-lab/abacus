import { balanceChecks, type Context } from '@abacus/application'
import type { CheckPage } from '@/components/balance-check-history'

/**
 * What an account was pointed at, most recent first, one page at a time:
 * `after` is the `next` of the page before. The accounts screen opens on the
 * first page, and its history asks for the older ones.
 */
export async function checkPage(context: Context, accountId: string, after?: string): Promise<CheckPage> {
  const { checks, next } = await balanceChecks(context, { accountId, after })
  return {
    checks: checks.map((check) => ({
      id: check.id,
      checkedOn: check.checkedOn,
      declared: Number(check.declaredBalance.amount),
      computed: Number(check.computedBalance.amount),
      gap: Number(check.gap.amount),
      settled: check.adjustmentId !== null,
      note: check.note,
    })),
    next,
  }
}
