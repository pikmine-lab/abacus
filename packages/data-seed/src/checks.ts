import {
  contextFor,
  correctBalanceCheck,
  decimalText,
  recordBalanceCheck,
  settleCheckGap,
} from '@abacus/application'
import { dayOfMonthAgo, daysAgo } from './calendar.ts'
import type { Ledger } from './ledger.ts'

/**
 * The balance checks, written last because each one freezes what the books
 * said on its day. Together they show every state the accounts screen reads:
 * a fresh check, an old one, a gap still open, a gap settled by an adjustment,
 * and an account never checked (the crypto wallet). One carries a note, as
 * a check read somewhere else than in the banking app does.
 */
export async function checks(userId: string, { accounts, actors }: Ledger): Promise<void> {
  const person = await contextFor(userId)
  // The declared balance is the computed one plus the gap wanted. What a check
  // computes depends on the account (the cash only, on an investment account),
  // so the check computes it itself, then is corrected to the figure "read".
  const check = async (accountId: string, checkedOn: string, gap = 0, note?: string) => {
    const { id, computedBalance } = await recordBalanceCheck(person, {
      accountId,
      declaredBalance: '0',
      checkedOn,
      note,
    })
    const declaredBalance = Math.round((Number(computedBalance.amount) + gap) * 100) / 100
    await correctBalanceCheck(person, { id, declaredBalance: decimalText(declaredBalance) })
    return id
  }

  await settleCheckGap(person, {
    checkId: await check(accounts.checking, dayOfMonthAgo(2, 27), -23.5),
    actor: { id: actors.unknown },
    note: 'Retrait non déclaré',
  })
  await check(accounts.checking, daysAgo(2))
  await check(accounts.savings, daysAgo(70), 0, 'Lu sur le relevé papier')
  await check(accounts.business, daysAgo(6), -12.4)
  await check(accounts.pea, daysAgo(20))
  await check(accounts.lifeInsurance, daysAgo(30))
}
