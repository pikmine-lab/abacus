import { resolveSort } from '@abacus/core/domain/sort'
import { listActivities } from '@abacus/core/services/catalog'
import { listInvoices } from '@abacus/core/services/invoices'
import { correctMovement as unlinkRefund } from '@abacus/core/services/movements'
import { spendingBreakdown } from '@abacus/core/services/reports'
import { eur, type Steps } from '@abacus/use-case-language'
import {
  accounts as accountsOf,
  categories as categoriesOf,
  commitments as commitmentsOf,
  contextFor,
  correctMovement,
  declareMovement,
  deleteMovement,
  listActors,
  movements as movementsOf,
  preferences,
} from '../src/index.ts'
import { DEFAULT_MOVEMENT_SORT, MOVEMENT_SORTS } from '../src/vocabulary.ts'
import { type PreparationContext, refusalOf } from './context.ts'

type MovementRef = Parameters<Steps['deleteMovement']>[0]
type MovementFilter = Parameters<Steps['readMovements']>[0]
type Selection = Parameters<typeof movementsOf>[1]

/** The first and last day of a month, "YYYY-MM". */
export function monthBounds(month: string): { from: string; to: string } {
  const [year, monthOfYear] = month.split('-').map(Number) as [number, number]
  const last = new Date(Date.UTC(year, monthOfYear, 0)).getUTCDate()
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` }
}

/** The movement a case points at: the one of that day whose counterparty bears that name. */
export async function movementOf(userId: string, { counterparty, on }: MovementRef) {
  const context = await contextFor(userId)
  const [{ movements }, { actors }, accounts] = await Promise.all([
    movementsOf(context, { from: on, to: on }),
    listActors(context, {}),
    accountsOf(context, {}),
  ])
  const name = new Map([...actors, ...accounts].map((e) => [e.id, e.name]))
  const found = movements.find((m) =>
    [m.targetActorId, m.sourceActorId, m.kind === 'transfer' ? m.targetAccountId : null].some(
      (id) => id && name.get(id) === counterparty,
    ),
  )
  if (!found) throw new Error(`no movement with "${counterparty}" on ${on}`)
  return found
}

/** The id of the entry of that name, which has to exist. */
function idOf(entries: { id: string; name: string }[], name: string): string {
  const found = entries.find((entry) => entry.name === name)
  if (!found) throw new Error(`nothing named "${name}"`)
  return found.id
}

export function ledgerSteps({ user, accountId, actorId }: PreparationContext): Partial<Steps> {
  const declare = async (movement: Parameters<typeof declareMovement>[1]) => {
    await declareMovement(await contextFor(user.id), movement)
  }
  /** The list being read a page at a time: its selection, and where its rest starts. */
  let reading: { selection: Selection; next: string | null } | undefined
  const selectionOf = async (filter: MovementFilter): Promise<Selection> => {
    const { account, actor, category, activity, sort, direction, ...stated } = filter
    const context = await contextFor(user.id)
    const [accounts, { actors }, categories, activities, preferred] = await Promise.all([
      accountsOf(context, {}),
      listActors(context, {}),
      categoriesOf(context, {}),
      listActivities(user.id),
      preferences(context, {}),
    ])
    return {
      reading: preferred.reading,
      ...stated,
      ...(account ? { accountId: idOf(accounts, account) } : {}),
      ...(actor ? { actorId: idOf(actors, actor) } : {}),
      ...(category === undefined ? {} : { categoryId: category && idOf(categories, category) }),
      ...(activity === undefined ? {} : { activityId: activity && idOf(activities, activity) }),
      sort: resolveSort(MOVEMENT_SORTS, DEFAULT_MOVEMENT_SORT, sort, direction),
    }
  }
  const readPage = async (selection: Selection, after?: string) => {
    const context = await contextFor(user.id)
    const [{ movements, next }, { actors }, accounts] = await Promise.all([
      movementsOf(context, { ...selection, after }),
      listActors(context, {}),
      accountsOf(context, {}),
    ])
    reading = { selection, next }
    const name = new Map([...actors, ...accounts].map((e) => [e.id, e.name]))
    return movements.map((m) => ({
      on: m.happenedOn,
      counterparty:
        name.get((m.kind === 'transfer' ? m.targetAccountId : (m.sourceActorId ?? m.targetActorId)) ?? '') ??
        '?',
      amount: m.amount,
    }))
  }
  const readNext = async () => {
    if (!reading) throw new Error('no list is being read')
    return reading.next === null ? [] : readPage(reading.selection, reading.next)
  }
  const correct = async (ref: MovementRef, correction: Omit<Parameters<typeof correctMovement>[1], 'id'>) => {
    const { id } = await movementOf(user.id, ref)
    await correctMovement(await contextFor(user.id), { id, ...correction })
  }

  return {
    async declareExpense({ account, amount, payee, on }) {
      await declare({
        happenedOn: on,
        ...amount,
        sourceAccountId: await accountId(account),
        targetActor: { id: await actorId(payee) },
      })
    },
    async declareForeignExpense({ account, paid, debited, payee, on }) {
      await declare({
        happenedOn: on,
        ...paid,
        eurAmount: debited.amount,
        sourceAccountId: await accountId(account),
        targetActor: { id: await actorId(payee) },
      })
    },
    async declareGhostExpense({ account, amount, payee, on }) {
      await declare({
        happenedOn: on,
        ...amount,
        sourceAccountId: await accountId(account),
        targetActor: { id: await actorId(payee) },
        ghost: true,
      })
    },
    async declareIncome({ account, amount, payer, on }) {
      await declare({
        happenedOn: on,
        ...amount,
        sourceActor: { id: await actorId(payer) },
        targetAccountId: await accountId(account),
      })
    },
    async declareTransfer({ from, to, amount, on }) {
      await declare({
        happenedOn: on,
        ...amount,
        sourceAccountId: await accountId(from),
        targetAccountId: await accountId(to),
      })
    },
    async declareSharedExpense({ account, amount, payee, on, shares, refundedNow }) {
      const refundShares = []
      for (const share of shares)
        refundShares.push({ debtor: { id: await actorId(share.debtor) }, amount: share.amount.amount })
      await declare({
        happenedOn: on,
        ...amount,
        sourceAccountId: await accountId(account),
        targetActor: { id: await actorId(payee) },
        refundShares,
        refundedNow,
      })
    },
    async declareRefund({ account, amount, debtor, on, refunds }) {
      await declare({
        happenedOn: on,
        ...amount,
        sourceActor: { id: await actorId(debtor) },
        targetAccountId: await accountId(account),
        refundsMovementId: (await movementOf(user.id, refunds)).id,
      })
    },
    async declareClaimPayment({ account, amount, payer, on, claim }) {
      const [{ shares }, { actors }] = await Promise.all([
        movementOf(user.id, claim.expense),
        listActors(await contextFor(user.id), {}),
      ])
      const debtor = actors.find((a) => a.name === claim.debtor)
      const share = shares.find((s) => s.debtorActorId === debtor?.id)
      if (!share) throw new Error(`${claim.debtor} owes nothing on "${claim.expense.counterparty}"`)
      const targetAccountId = await accountId(account)
      return refusalOf(() =>
        declare({
          happenedOn: on,
          ...amount,
          sourceActor: { name: payer, create: true },
          targetAccountId,
          refundsShareId: share.id,
        }),
      )
    },
    async linkRefund({ refund, refunds }) {
      await correct(refunds, { refundedBy: [(await movementOf(user.id, refund)).id] })
    },
    async correctMovementAmount({ movement, amount }) {
      await correct(movement, { amount: amount.amount })
    },
    async deleteMovement(movement) {
      const { id } = await movementOf(user.id, movement)
      await deleteMovement(await contextFor(user.id), { id })
    },
    async unlinkRefund(refund) {
      await unlinkRefund(user.id, (await movementOf(user.id, refund)).id, {
        refundsMovementId: null,
        refundsShareId: null,
      })
    },
    async readNetSpent({ payee, month }) {
      const context = await contextFor(user.id)
      const actor = (await listActors(context, {})).actors.find((a) => a.name === payee)
      if (!actor) return eur('0.00')
      const { from, to } = monthBounds(month)
      const { reading } = await preferences(context, {})
      const rows = await spendingBreakdown(user.id, from, to, 'actor', 'expense', reading, {
        actorId: actor.id,
      })
      return eur(Number(rows[0]?.net ?? 0).toFixed(2))
    },
    async fileMovement({ movement, category }) {
      const found = (await categoriesOf(await contextFor(user.id), {})).find((c) => c.name === category)
      if (!found) throw new Error(`no category named "${category}"`)
      await correct(movement, { categoryId: found.id })
    },
    async attachMovementToMonth({ movement, month }) {
      await correct(movement, { accrualMonth: month })
    },
    async readListedReturns(expense) {
      const { shares, drawn } = await movementOf(user.id, expense)
      const over = shares.filter((s) => s.state !== 'open')
      const refunded = over.reduce((sum, s) => sum + Number(s.refunded.amount), 0)
      return {
        ...(over.length > 0 ? { refunded: eur(refunded.toFixed(2)) } : {}),
        ...(drawn ? { drawn } : {}),
      }
    },
    async readMovements(filter) {
      const lines = await readPage(await selectionOf(filter))
      while (reading?.next) lines.push(...(await readNext()))
      return lines
    },
    async readFirstMovements(filter) {
      return readPage(await selectionOf(filter))
    },
    readNextMovements: readNext,
    async readMovementLinks(movement) {
      const m = await movementOf(user.id, movement)
      const ids = m.refundsMovementId ? [m.refundsMovementId] : []
      const [expense] = (await movementsOf(await contextFor(user.id), { ids })).movements
      const commitmentId =
        m.commitmentId ?? m.reservesCommitmentId ?? m.refundsCommitmentId ?? expense?.commitmentId ?? null
      const [activities, { commitments }, invoices] = await Promise.all([
        listActivities(user.id),
        commitmentsOf(await contextFor(user.id), { activeOnly: false }),
        m.invoiceId ? listInvoices(user.id) : [],
      ])
      const activity = activities.find((a) => a.id === m.activityId)?.name
      const commitment = commitments.find((c) => c.id === commitmentId)?.label
      const invoice = invoices.find((i) => i.id === m.invoiceId)?.reference ?? undefined
      const origin = m.commitmentId ? 'commitment' : m.balanceCheckId ? 'balanceCheck' : undefined
      return {
        ...(activity ? { activity } : {}),
        ...(commitment ? { commitment } : {}),
        ...(invoice ? { invoice } : {}),
        ...(origin ? { origin } : {}),
      }
    },
  }
}
