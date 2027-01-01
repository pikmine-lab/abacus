import { listActivities } from '@abacus/core/services/catalog'
import { listAssets } from '@abacus/core/services/investments'
import type { Steps } from '@abacus/use-case-language'
import {
  accounts,
  cancelCommitment,
  cards,
  categories as categoriesOf,
  changeCommitmentAccount,
  changeCommitmentPrice,
  commitments as commitmentsOf,
  confirmOccurrence,
  contextFor,
  correctMovement,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  declareMovement,
  editCommitment,
  financingSchedule,
  judgeSubscription,
  listActors,
  reviseSchedule,
  skipOccurrence,
} from '../src/index.ts'
import type { PreparationContext } from './context.ts'
import { movementOf } from './ledger.ts'

export function commitmentsSteps({ user, accountId, actorId }: PreparationContext): Partial<Steps> {
  const context = () => contextFor(user.id)
  async function commitment(label: string) {
    const all = (await commitmentsOf(await context(), { activeOnly: false })).commitments
    const found = all.find((c) => c.label === label)
    if (!found) throw new Error(`no commitment named "${label}"`)
    return found
  }
  const idOf = async (label: string) => (await commitment(label)).id
  const linesOf = async (id: string) => (await financingSchedule(await context(), { id })).installments
  const cardsByName = async () => new Map((await cards(await context(), {})).map((c) => [c.name, c.id]))
  async function cardId(name: string | undefined) {
    if (name === undefined) return undefined
    const id = (await cardsByName()).get(name)
    if (!id) throw new Error(`no card named "${name}"`)
    return id
  }

  return {
    async createSubscription({ label, payee, account, amount, firstDueOn, every, card }) {
      await createSubscription(await context(), {
        label,
        actor: { id: await actorId(payee) },
        accountId: await accountId(account),
        ...amount,
        periodUnit: every?.unit ?? 'month',
        periodCount: every?.count,
        firstDueOn,
        cardId: await cardId(card),
      })
    },
    async createRecurringIncome({ label, payer, account, amount, firstDueOn, every }) {
      await createSubscription(await context(), {
        label,
        actor: { id: await actorId(payer) },
        accountId: await accountId(account),
        direction: 'incoming',
        amount: amount.amount,
        periodUnit: every?.unit ?? 'month',
        periodCount: every?.count,
        firstDueOn,
      })
    },
    async createInvestmentPlan({ label, from, to, asset, amount, firstDueOn, every }) {
      const bought = (await listAssets(user.id)).find((a) => a.name === asset)
      if (!bought) throw new Error(`no asset named "${asset}"`)
      await createInvestmentPlan(await context(), {
        label,
        accountId: await accountId(from),
        targetAccountId: await accountId(to),
        asset: { id: bought.id },
        amount: amount.amount,
        periodUnit: every?.unit ?? 'month',
        periodCount: every?.count,
        firstDueOn,
      })
    },
    async createFinancing(financing) {
      const { label, creditor, account, total, instalments, firstDueOn, plan, card, shares } = financing
      const refundShares = []
      for (const { debtor, amount, onTotal } of shares ?? [])
        refundShares.push({
          debtor: { id: await actorId(debtor) },
          amount: amount.amount,
          perOccurrence: !onTotal,
        })
      await createFinancing(await context(), {
        label,
        actor: { id: await actorId(creditor) },
        accountId: await accountId(account),
        totalAmount: total.amount,
        currency: total.currency,
        installmentsTotal: instalments,
        installments: plan?.map(({ dueOn, amount }) => ({ dueOn, amount: amount.amount })),
        periodUnit: 'month',
        firstDueOn,
        cardId: await cardId(card),
        ...(shares ? { refundShares } : {}),
      })
    },
    async reviseSchedule({ financing, plan }) {
      const id = await idOf(financing)
      const current = await linesOf(id)
      const onDay = new Map(current.map((line) => [line.dueOn as string, line.id]))
      const sameDays = plan.every((line) => onDay.has(line.dueOn))
      await reviseSchedule(await context(), {
        id,
        installments: plan.map((line, index) => ({
          id: sameDays ? onDay.get(line.dueOn) : current[index]?.id,
          dueOn: line.dueOn,
          amount: line.amount.amount,
        })),
      })
    },
    async readSchedule(financing) {
      return (await linesOf(await idOf(financing))).map(({ dueOn, amount }) => ({ dueOn, amount }))
    },
    async confirmOccurrence(label, { amount, on, usualFromNowOn, euros } = {}) {
      await confirmOccurrence(await context(), {
        id: await idOf(label),
        amount: amount?.amount,
        happenedOn: on,
        usualFromNowOn,
        eurAmount: euros?.amount,
      })
    },
    async confirmPlacement({ plan, quantity, invested }) {
      await confirmOccurrence(await context(), {
        id: await idOf(plan),
        quantity,
        investedAmount: invested?.amount,
      })
    },
    async skipOccurrence(label) {
      await skipOccurrence(await context(), { id: await idOf(label) })
    },
    async judgeSubscription({ subscription, judgment, note }) {
      await judgeSubscription(await context(), { id: await idOf(subscription), judgment, note })
    },
    async renameCommitment({ commitment: label, label: renamed }) {
      await editCommitment(await context(), { id: await idOf(label), label: renamed })
    },
    async changeCommitmentAccount({ commitment: label, account, on }) {
      await changeCommitmentAccount(await context(), {
        id: await idOf(label),
        accountId: await accountId(account),
        effectiveOn: on,
      })
    },
    async changeCommitmentAmount({ commitment: label, amount }) {
      await changeCommitmentPrice(await context(), { id: await idOf(label), amount: amount.amount })
    },
    async endCommitment(label, on) {
      await cancelCommitment(await context(), { id: await idOf(label), effectiveOn: on })
    },
    async receiveForCommitment({ commitment: label, account, payer, amount, on }) {
      await declareMovement(await context(), {
        happenedOn: on,
        ...amount,
        sourceActor: { id: await actorId(payer) },
        targetAccountId: await accountId(account),
        reservesCommitmentId: await idOf(label),
      })
    },
    async unlinkFromCommitment(income) {
      const { id } = await movementOf(user.id, income)
      await correctMovement(await context(), { id, reservesCommitmentId: null })
    },
    async readRunningCommitments() {
      return (await commitmentsOf(await context(), {})).commitments.map((c) => c.label).sort()
    },
    async readCommitment(label) {
      const c = await commitment(label)
      const names = new Map((await accounts(await context(), {})).map((a) => [a.id, a.name]))
      const ended = c.cancelledOn !== null || c.settledOn !== null
      const card = [...(await cardsByName())].find(([, id]) => id === c.cardId)?.[0]
      return {
        account: names.get(c.accountId) ?? '',
        amount: c.amount,
        ...(card ? { card } : {}),
        ...(ended ? {} : { nextDueOn: c.nextDueOn }),
        ...(c.judgment ? { judgment: c.judgment } : {}),
        ...(c.judgmentNote ? { judgmentNote: c.judgmentNote } : {}),
        ...(c.progress ? { remainingDue: c.progress.remainingDue } : {}),
        ...(c.reserve ? { reserveLeft: c.reserve.remaining } : {}),
      }
    },
    async correctCommitment({ commitment: label, category, activity, shares }) {
      const [categories, activities] = await Promise.all([
        categoriesOf(await context(), {}),
        listActivities(user.id),
      ])
      const named = <T extends { id: string; name: string }>(list: T[], name: string) => {
        const found = list.find((e) => e.name === name)
        if (!found) throw new Error(`no category or activity named "${name}"`)
        return found.id
      }
      const refundShares = await Promise.all(
        (shares ?? []).map(async ({ debtor, amount }) => ({
          debtor: { id: await actorId(debtor) },
          amount: amount.amount,
          perOccurrence: true,
        })),
      )
      await editCommitment(await context(), {
        id: await idOf(label),
        ...(category ? { categoryId: named(categories, category) } : {}),
        ...(activity ? { activityId: named(activities, activity) } : {}),
        ...(shares ? { refundShares } : {}),
      })
    },
    async readCommitmentTerms(label) {
      const c = await commitment(label)
      const person = await context()
      const [{ actors }, categories, activities] = await Promise.all([
        listActors(person, {}),
        categoriesOf(person, {}),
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
        ...(c.monthlyExpectedBack ? { monthlyExpectedRefund: c.monthlyExpectedBack } : {}),
      }
    },
    async readCommitmentEnd(label) {
      const c = await commitment(label)
      const endedOn = c.cancelledOn ?? c.settledOn
      if (!endedOn) throw new Error(`no ended commitment named "${label}"`)
      return endedOn
    },
  }
}
