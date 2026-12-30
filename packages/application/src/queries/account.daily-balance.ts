import * as ledger from '@abacus/ledger'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day, id } from '../fields.ts'

/**
 * The balance of one account, or of every open one, on each day of a window:
 * the month of today, from the first declared day when it is later, unless one
 * is asked for. That one is answered whole, days before anything was declared
 * included; `declaredOnly` starts it on the first declared day instead.
 */
export const dailyBalance = defineEntry({
  name: 'account.daily-balance',
  kind: 'query',
  access: 'owner',
  input: z
    .object({
      accountId: id.optional(),
      from: day.optional(),
      to: day.optional(),
      declaredOnly: z.boolean().optional(),
    })
    .refine(({ from, to }) => (from === undefined) === (to === undefined), 'Both from and to, or neither'),
  output: z.array(z.object({ day: dayOutput, accountId: z.string(), balance: amountOutput })),
  async run({ sql, context: { userId, today } }, { accountId, from, to, declaredOnly }) {
    const accounts = accountId
      ? [await ledger.accountOf(sql, userId, accountId)]
      : await ledger.listAccounts(sql, userId, today)
    const window = from && to ? { from, to } : await ledger.defaultWindow(sql, userId, today)
    if (declaredOnly) {
      const first = (await ledger.firstDeclaredDay(sql, userId)) ?? window.to
      if (first > window.from) window.from = first
    }
    const currencies = new Map(accounts.map((account) => [account.id, account.currency]))
    const points = await ledger.balanceSeries(sql, userId, window, accountId)
    return points.flatMap(({ balance, ...point }) => {
      const currency = currencies.get(point.accountId)
      // Declared since the accounts were read: it has no currency here yet.
      return currency ? [{ ...point, balance: { amount: balance, currency } }] : []
    })
  },
})
