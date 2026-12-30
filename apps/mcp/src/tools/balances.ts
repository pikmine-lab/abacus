import { type Context, dailyBalance } from '@abacus/application'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { requireAccountByName } from '../resolve.ts'
import { fail, isoDate, ok, run, windowProblem } from './shared.ts'

export function registerBalanceTools(server: McpServer, context: Context): void {
  const { userId } = context
  server.registerTool(
    'get_balance_history',
    {
      description:
        "The balance of one account, day by day, as the web home's chart draws it: what the account held on each day, its opening included, every movement up to that day counted on the day the money moved (a deferred card's purchase only once its statement is debited). On an investment account that is its cash: the money its operations moved counts too (a purchase and a fee take some, a sale and a dividend bring some), what it holds never does. Without from and to, the window the home draws: this month, from the first declared day when it is later; only the month's last day when nothing is declared; no day when the history starts after this month. At most 366 days per call. Amounts are decimal strings in the account's currency.",
      inputSchema: z.object({
        account: z.string().max(200).describe('The account, by name'),
        from: isoDate.optional().describe('YYYY-MM-DD, the first day. With to'),
        to: isoDate.optional().describe('YYYY-MM-DD, the last day, included. With from'),
      }),
    },
    async (a) =>
      run(async () => {
        const account = await requireAccountByName(userId, a.account)
        if ((a.from === undefined) !== (a.to === undefined)) return fail('Give both from and to, or neither.')
        if (a.from && a.to) {
          const problem = windowProblem(a.from, a.to)
          if (problem) return fail(problem)
        }
        const points = await dailyBalance(context, { accountId: account.id, from: a.from, to: a.to })
        return ok({
          account: account.name,
          currency: account.currency,
          days: points.map((p) => ({ day: p.day, balance: p.balance.amount })),
        })
      }),
  )
}
