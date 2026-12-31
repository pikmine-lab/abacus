import { eur, type Steps } from '@abacus/use-case-language'
import type { McpContext } from './context.ts'
import { movementOf } from './ledger.ts'

const money = (value: number, currency = 'EUR') => ({ ...eur(value.toFixed(2)), currency })

type Judgment = Parameters<Steps['judgeSubscription']>[0]['judgment']

interface ListedCommitment {
  type: 'subscription' | 'financing' | 'investment_plan'
  label: string
  account: string
  amount?: number
  installment?: number
  judgment?: Judgment | 'not judged'
  judgmentNote?: string
  remainingDue?: number
  reserve?: { remaining: number }
  card?: string
  currency?: string
  cancelledOn?: string
  settledOn?: string
  nextDueOn?: string
  payee?: string
  category?: string
  activity?: string
  monthlyExpectedRefund?: { amount: string; currency: string }
}

export function commitmentsSteps(ctx: McpContext): Partial<Steps> {
  const { call, batch } = ctx

  /** Confirms or skips one occurrence; the tool answers line by line, a failed line with ok: false. */
  async function occurrence(item: Record<string, unknown>) {
    const { results } = await call<{ results: { ok?: boolean; error?: string }[] }>('confirm_due_movements', {
      items: [item],
    })
    const failed = results.find((r) => r.ok === false)
    if (failed) throw new Error(failed.error ?? 'refused')
  }

  return {
    async createSubscription({ label, payee, account, amount, firstDueOn, every, card }) {
      await call('manage_subscription', {
        action: 'create',
        label,
        actor: payee,
        account,
        amount: Number(amount.amount),
        currency: amount.currency,
        periodUnit: every?.unit,
        periodCount: every?.count,
        firstDueOn,
        card,
      })
    },
    async createRecurringIncome({ label, payer, account, amount, firstDueOn, every }) {
      await call('manage_subscription', {
        action: 'create',
        label,
        actor: payer,
        account,
        amount: Number(amount.amount),
        firstDueOn,
        periodUnit: every?.unit,
        periodCount: every?.count,
        direction: 'incoming',
      })
    },
    async createInvestmentPlan({ label, from, to, asset, amount, firstDueOn, every }) {
      await call('manage_investment_plan', {
        action: 'create',
        label,
        account: from,
        targetAccount: to,
        asset,
        amount: Number(amount.amount),
        periodUnit: every?.unit,
        periodCount: every?.count,
        firstDueOn,
      })
    },
    async createFinancing(financing) {
      const { label, creditor, account, total, instalments, firstDueOn, plan, card, shares } = financing
      await call('declare_financing', {
        label,
        actor: creditor,
        account,
        totalAmount: Number(total.amount),
        currency: total.currency,
        installmentsTotal: instalments,
        installments: plan?.map((line) => ({ dueOn: line.dueOn, amount: Number(line.amount.amount) })),
        firstDueOn,
        card,
        expectedRefunds: shares?.map(({ debtor, amount, onTotal }) => ({
          from: debtor,
          amount: Number(amount.amount),
          onTotal,
        })),
      })
    },
    async reviseSchedule({ financing, plan }) {
      const { installments } = await call<{ installments: { id: string; dueOn: string }[] }>(
        'manage_financing_schedule',
        { action: 'show', commitment: financing },
      )
      const onDay = new Map(installments.map((line) => [line.dueOn, line.id]))
      const sameDays = plan.every((line) => onDay.has(line.dueOn))
      await call('manage_financing_schedule', {
        action: 'revise',
        commitment: financing,
        installments: plan.map((line, index) => ({
          id: sameDays ? onDay.get(line.dueOn) : installments[index]?.id,
          dueOn: line.dueOn,
          amount: Number(line.amount.amount),
        })),
      })
    },
    async readSchedule(financing) {
      const { installments, currency } = await call<{
        currency?: string
        installments: { dueOn: string; amount: number }[]
      }>('manage_financing_schedule', { action: 'show', commitment: financing })
      return installments.map((i) => ({ dueOn: i.dueOn, amount: money(i.amount, currency) }))
    },
    async confirmOccurrence(commitment, { amount, on, usualFromNowOn, euros } = {}) {
      await occurrence({
        commitment,
        action: 'confirm',
        amount: amount && Number(amount.amount),
        date: on,
        amountIsTheNewNorm: usualFromNowOn,
        eurAmount: euros && Number(euros.amount),
      })
    },
    async confirmPlacement({ plan, quantity, invested }) {
      await occurrence({
        commitment: plan,
        action: 'confirm',
        quantity: Number(quantity),
        investedAmount: invested && Number(invested.amount),
      })
    },
    async skipOccurrence(commitment) {
      await occurrence({ commitment, action: 'skip' })
    },
    async judgeSubscription({ subscription, judgment, note }) {
      await call('manage_subscription', {
        action: 'set_judgment',
        commitment: subscription,
        judgment,
        judgmentNote: note,
      })
    },
    async renameCommitment({ commitment, label }) {
      await call('update_commitment', { commitment, label })
    },
    async changeCommitmentAccount({ commitment, account, on }) {
      await call('change_commitment_account', { commitment, account, effectiveOn: on })
    },
    async changeCommitmentAmount({ commitment, amount }) {
      const { type } = await listed(commitment)
      if (type === 'investment_plan')
        await call('manage_investment_plan', {
          action: 'change_amount',
          commitment,
          amount: Number(amount.amount),
        })
      else
        await call('manage_subscription', {
          action: 'change_price',
          commitment,
          amount: Number(amount.amount),
        })
    },
    async endCommitment(commitment, on) {
      const { type } = await listed(commitment)
      await call(type === 'investment_plan' ? 'manage_investment_plan' : 'manage_subscription', {
        action: 'cancel',
        commitment,
        effectiveOn: on,
      })
    },
    async receiveForCommitment({ commitment, account, payer, amount, on }) {
      await batch('declare_movements', {
        movements: [
          {
            type: 'income',
            date: on,
            amount: Number(amount.amount),
            account,
            actor: payer,
            forCommitment: commitment,
          },
        ],
        createUnknownActors: true,
      })
    },
    async unlinkFromCommitment(income) {
      await call('fix_movement', {
        movement: (await movementOf(ctx, income)).id,
        action: 'correct',
        forCommitment: 'none',
      })
    },
    async readRunningCommitments() {
      const { commitments } = await call<{ commitments: ListedCommitment[] }>('list_commitments', {})
      return commitments
        .filter((c) => !c.cancelledOn && !c.settledOn)
        .map((c) => c.label)
        .sort()
    },
    async readCommitment(label) {
      const c = await listed(label)
      const ended = c.cancelledOn !== undefined || c.settledOn !== undefined
      return {
        account: c.account,
        amount: money(c.type === 'financing' ? c.installment! : c.amount!, c.currency),
        ...(c.card ? { card: c.card } : {}),
        ...(ended || !c.nextDueOn ? {} : { nextDueOn: c.nextDueOn }),
        ...(c.judgment && c.judgment !== 'not judged' ? { judgment: c.judgment } : {}),
        ...(c.judgmentNote ? { judgmentNote: c.judgmentNote } : {}),
        ...(c.remainingDue !== undefined ? { remainingDue: money(c.remainingDue, c.currency) } : {}),
        ...(c.reserve ? { reserveLeft: money(c.reserve.remaining) } : {}),
      }
    },
    async readCommitmentEnd(label) {
      const { cancelledOn, settledOn } = await listed(label)
      const endedOn = cancelledOn ?? settledOn
      if (!endedOn) throw new Error(`"${label}" has not ended`)
      return endedOn
    },
    async readCommitmentTerms(label) {
      const { payee, category, activity, monthlyExpectedRefund } = await listed(label)
      if (!payee) throw new Error(`"${label}" pays nobody`)
      return {
        payee,
        ...(category ? { category } : {}),
        ...(activity ? { activity } : {}),
        ...(monthlyExpectedRefund ? { monthlyExpectedRefund } : {}),
      }
    },
  }

  async function listed(label: string): Promise<ListedCommitment> {
    const { commitments } = await call<{ commitments: ListedCommitment[] }>('list_commitments', {
      includeCancelled: true,
    })
    const found = commitments.find((c) => c.label === label)
    if (!found) throw new Error(`no commitment named "${label}"`)
    return found
  }
}
