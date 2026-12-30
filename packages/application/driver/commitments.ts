import { listActivities } from '@abacus/core/services/catalog'
import {
  cancelCommitment,
  changeAmount,
  confirmNextOccurrence,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  editCommitment,
  financingSchedule,
  listCommitmentsWithProgress,
  monthlyExpectedRefundEur,
  moveAccount,
  reviseSchedule,
  setJudgment,
  skipNextOccurrence,
} from '@abacus/core/services/commitments'
import { listAssets } from '@abacus/core/services/investments'
import { eur, type Steps } from '@abacus/use-case-language'
import {
  accounts,
  cards,
  categories as categoriesOf,
  contextFor,
  declareMovement,
  listActors,
} from '../src/index.ts'
import { amountOf, type PreparationContext } from './context.ts'

const money = (value: string | number, currency = 'EUR') => ({ ...eur(Number(value).toFixed(2)), currency })

export function commitmentsSteps({ user, accountId, actorId }: PreparationContext): Partial<Steps> {
  async function commitment(label: string) {
    const found = (await listCommitmentsWithProgress(user.id, false)).find((c) => c.label === label)
    if (!found) throw new Error(`no commitment named "${label}"`)
    return found
  }
  const idOf = async (label: string) => (await commitment(label)).id
  const cardsByName = async () =>
    new Map((await cards(await contextFor(user.id), {})).map((c) => [c.name, c.id]))
  async function cardId(name: string | undefined) {
    if (name === undefined) return undefined
    const id = (await cardsByName()).get(name)
    if (!id) throw new Error(`no card named "${name}"`)
    return id
  }

  return {
    async createSubscription({ label, payee, account, amount, firstDueOn, every, card }) {
      await createSubscription(user.id, {
        label,
        actorId: await actorId(payee),
        accountId: await accountId(account),
        amount: amountOf(amount),
        currency: amount.currency,
        periodUnit: every?.unit ?? 'month',
        periodCount: every?.count,
        firstDueOn,
        cardId: await cardId(card),
      })
    },
    async createRecurringIncome({ label, payer, account, amount, firstDueOn, every }) {
      await createSubscription(user.id, {
        label,
        actorId: await actorId(payer),
        accountId: await accountId(account),
        direction: 'incoming',
        amount: amountOf(amount),
        periodUnit: every?.unit ?? 'month',
        periodCount: every?.count,
        firstDueOn,
      })
    },
    async createInvestmentPlan({ label, from, to, asset, amount, firstDueOn, every }) {
      const bought = (await listAssets(user.id)).find((a) => a.name === asset)
      if (!bought) throw new Error(`no asset named "${asset}"`)
      await createInvestmentPlan(user.id, {
        label,
        accountId: await accountId(from),
        targetAccountId: await accountId(to),
        assetId: bought.id,
        amount: amountOf(amount),
        periodUnit: every?.unit ?? 'month',
        periodCount: every?.count,
        firstDueOn,
      })
    },
    async createFinancing({ label, creditor, account, total, instalments, firstDueOn, plan, card }) {
      await createFinancing(user.id, {
        label,
        actorId: await actorId(creditor),
        accountId: await accountId(account),
        totalAmount: amountOf(total),
        currency: total.currency,
        installmentsTotal: instalments,
        installments: plan?.map((line) => ({ dueOn: line.dueOn, amount: amountOf(line.amount) })),
        periodUnit: 'month',
        firstDueOn,
        cardId: await cardId(card),
      })
    },
    async reviseSchedule({ financing, plan }) {
      const id = await idOf(financing)
      const current = await financingSchedule(user.id, id)
      const onDay = new Map(current.map((line) => [line.dueOn, line.id]))
      const sameDays = plan.every((line) => onDay.has(line.dueOn))
      await reviseSchedule(
        user.id,
        id,
        plan.map((line, index) => ({
          id: sameDays ? onDay.get(line.dueOn) : current[index]?.id,
          dueOn: line.dueOn,
          amount: amountOf(line.amount),
        })),
      )
    },
    async readSchedule(financing) {
      const { id, currency } = await commitment(financing)
      return (await financingSchedule(user.id, id)).map((i) => ({
        dueOn: i.dueOn,
        amount: money(i.amount, currency),
      }))
    },
    async confirmOccurrence(label, { amount, on, usualFromNowOn, euros } = {}) {
      await confirmNextOccurrence(user.id, await idOf(label), {
        amount: amount && amountOf(amount),
        happenedOn: on,
        updateReference: usualFromNowOn,
        eurAmount: euros && amountOf(euros),
      })
    },
    async confirmPlacement({ plan, quantity, invested }) {
      await confirmNextOccurrence(user.id, await idOf(plan), {
        quantity: Number(quantity),
        investedAmount: invested && amountOf(invested),
      })
    },
    async skipOccurrence(label) {
      await skipNextOccurrence(user.id, await idOf(label))
    },
    async judgeSubscription({ subscription, judgment, note }) {
      await setJudgment(user.id, await idOf(subscription), judgment, note)
    },
    async renameCommitment({ commitment: label, label: renamed }) {
      await editCommitment(user.id, await idOf(label), { label: renamed })
    },
    async changeCommitmentAccount({ commitment: label, account, on }) {
      await moveAccount(user.id, await idOf(label), await accountId(account), on)
    },
    async changeCommitmentAmount({ commitment: label, amount }) {
      await changeAmount(user.id, await idOf(label), amountOf(amount))
    },
    async endCommitment(label, on) {
      await cancelCommitment(user.id, await idOf(label), on)
    },
    async receiveForCommitment({ commitment: label, account, payer, amount, on }) {
      await declareMovement(await contextFor(user.id), {
        happenedOn: on,
        ...amount,
        sourceActor: { id: await actorId(payer) },
        targetAccountId: await accountId(account),
        reservesCommitmentId: await idOf(label),
      })
    },
    async readRunningCommitments() {
      return (await listCommitmentsWithProgress(user.id, true))
        .filter((c) => !c.settledOn)
        .map((c) => c.label)
        .sort()
    },
    async readCommitment(label) {
      const c = await commitment(label)
      const names = new Map((await accounts(await contextFor(user.id), {})).map((a) => [a.id, a.name]))
      const ended = c.cancelledOn !== null || (c.settledOn ?? null) !== null
      const card = [...(await cardsByName())].find(([, id]) => id === c.cardId)?.[0]
      return {
        account: names.get(c.accountId) ?? '',
        amount: money(c.amount, c.currency),
        ...(card ? { card } : {}),
        ...(ended ? {} : { nextDueOn: c.nextDueOn }),
        ...(c.judgment ? { judgment: c.judgment } : {}),
        ...(c.judgmentNote ? { judgmentNote: c.judgmentNote } : {}),
        ...(c.progress ? { remainingDue: money(c.progress.remainingDue, c.currency) } : {}),
        ...(c.reserve ? { reserveLeft: money(c.reserve.remaining) } : {}),
      }
    },
    async correctCommitment({ commitment: label, category, activity, shares }) {
      const [categories, activities] = await Promise.all([
        categoriesOf(await contextFor(user.id), {}),
        listActivities(user.id),
      ])
      const named = <T extends { id: string; name: string }>(list: T[], name: string) => {
        const found = list.find((e) => e.name === name)
        if (!found) throw new Error(`no category or activity named "${name}"`)
        return found.id
      }
      await editCommitment(user.id, await idOf(label), {
        ...(category ? { categoryId: named(categories, category) } : {}),
        ...(activity ? { activityId: named(activities, activity) } : {}),
        ...(shares
          ? {
              refundShares: await Promise.all(
                shares.map(async (share) => ({
                  debtorActorId: await actorId(share.debtor),
                  amount: amountOf(share.amount),
                  perOccurrence: true,
                })),
              ),
            }
          : {}),
      })
    },
    async readCommitmentTerms(label) {
      const c = await commitment(label)
      const context = await contextFor(user.id)
      const [{ actors }, categories, activities] = await Promise.all([
        listActors(context, {}),
        categoriesOf(context, {}),
        listActivities(user.id),
      ])
      const payee = actors.find((a) => a.id === c.actorId)?.name
      if (!payee) throw new Error(`"${label}" pays nobody`)
      const category = categories.find((e) => e.id === c.categoryId)?.name
      const activity = activities.find((e) => e.id === c.activityId)?.name
      return {
        payee,
        ...(category ? { category } : {}),
        ...(activity ? { activity } : {}),
        ...(c.refundEur !== null ? { monthlyExpectedRefund: money(monthlyExpectedRefundEur(c)) } : {}),
      }
    },
    async readCommitmentEnd(label) {
      const c = (await listCommitmentsWithProgress(user.id, true)).find((e) => e.label === label)
      const endedOn = c?.cancelledOn ?? c?.settledOn
      if (!endedOn) throw new Error(`no ended commitment named "${label}"`)
      return endedOn
    },
  }
}
