import { eur, type Steps } from '@abacus/use-case-language'
import { contextFor, dailyBalance } from '../src/index.ts'
import type { PreparationContext } from './context.ts'

export function balanceHistorySteps({ user, accountId }: PreparationContext): Partial<Steps> {
  return {
    async readBalanceAcrossTheMonth(account) {
      const points = await dailyBalance(await contextFor(user.id), { accountId: await accountId(account) })
      const point = (p: (typeof points)[number] | undefined) => {
        if (!p) throw new Error(`no balance history for "${account}"`)
        return { on: p.day, balance: eur(p.balance.amount) }
      }
      return { first: point(points[0]), last: point(points.at(-1)) }
    },
  }
}
