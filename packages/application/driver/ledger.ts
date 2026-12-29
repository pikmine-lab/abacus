import { resolveSort } from '@abacus/core/domain/sort'
import { listAccounts } from '@abacus/core/services/accounts'
import { listActors } from '@abacus/core/services/actors'
import { listActivities, listCategories } from '@abacus/core/services/catalog'
import { listCommitments } from '@abacus/core/services/commitments'
import { listInvoices } from '@abacus/core/services/invoices'
import {
  correctMovement,
  DEFAULT_MOVEMENT_SORT,
  declareMovement,
  deleteMovement,
  listMovements,
  MOVEMENT_SORTS,
  readMovement,
} from '@abacus/core/services/movements'
import { spendingBreakdown } from '@abacus/core/services/reports'
import { eur, type Steps } from '@abacus/use-case-language'
import { contextFor, preferences } from '../src/index.ts'
import { amountOf, type PreparationContext } from './context.ts'

type MovementRef = Parameters<Steps['deleteMovement']>[0]

/** The first and last day of a month, "YYYY-MM". */
export function monthBounds(month: string): { from: string; to: string } {
  const [year, monthOfYear] = month.split('-').map(Number) as [number, number]
  const last = new Date(Date.UTC(year, monthOfYear, 0)).getUTCDate()
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` }
}

/** The movement a case points at: the one of that day whose counterparty bears that name. */
export async function movementOf(userId: string, { counterparty, on }: MovementRef) {
  const [movements, actors, accounts] = await Promise.all([
    listMovements(userId, { from: on, to: on }),
    listActors(userId),
    listAccounts(userId),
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
  return {
    async declareExpense({ account, amount, payee, on }) {
      await declareMovement(user.id, {
        happenedOn: on,
        amount: amountOf(amount),
        sourceAccountId: await accountId(account),
        targetActorId: await actorId(payee),
      })
    },
    async declareForeignExpense({ account, paid, debited, payee, on }) {
      await declareMovement(user.id, {
        happenedOn: on,
        amount: amountOf(paid),
        currency: paid.currency,
        eurAmount: amountOf(debited),
        sourceAccountId: await accountId(account),
        targetActorId: await actorId(payee),
      })
    },
    async declareIncome({ account, amount, payer, on }) {
      await declareMovement(user.id, {
        happenedOn: on,
        amount: amountOf(amount),
        sourceActorId: await actorId(payer),
        targetAccountId: await accountId(account),
      })
    },
    async declareTransfer({ from, to, amount, on }) {
      await declareMovement(user.id, {
        happenedOn: on,
        amount: amountOf(amount),
        sourceAccountId: await accountId(from),
        targetAccountId: await accountId(to),
      })
    },
    async declareSharedExpense({ account, amount, payee, on, shares }) {
      const refundShares = []
      for (const share of shares)
        refundShares.push({ debtorActorId: await actorId(share.debtor), amount: amountOf(share.amount) })
      await declareMovement(user.id, {
        happenedOn: on,
        amount: amountOf(amount),
        sourceAccountId: await accountId(account),
        targetActorId: await actorId(payee),
        refundShares,
      })
    },
    async declareRefund({ account, amount, debtor, on, refunds }) {
      await declareMovement(user.id, {
        happenedOn: on,
        amount: amountOf(amount),
        sourceActorId: await actorId(debtor),
        targetAccountId: await accountId(account),
        refundsMovementId: (await movementOf(user.id, refunds)).id,
      })
    },
    async correctMovementAmount({ movement, amount }) {
      await correctMovement(user.id, (await movementOf(user.id, movement)).id, { amount: amountOf(amount) })
    },
    async deleteMovement(movement) {
      await deleteMovement(user.id, (await movementOf(user.id, movement)).id)
    },
    async unlinkRefund(refund) {
      await correctMovement(user.id, (await movementOf(user.id, refund)).id, {
        refundsMovementId: null,
        refundsShareId: null,
      })
    },
    async readNetSpent({ payee, month }) {
      const actor = (await listActors(user.id)).find((a) => a.name === payee)
      if (!actor) return eur('0.00')
      const { from, to } = monthBounds(month)
      const { reading } = await preferences(await contextFor(user.id), {})
      const rows = await spendingBreakdown(user.id, from, to, 'actor', 'expense', reading, {
        actorId: actor.id,
      })
      return eur(Number(rows[0]?.net ?? 0).toFixed(2))
    },
    async fileMovement({ movement, category }) {
      const found = (await listCategories(user.id)).find((c) => c.name === category)
      if (!found) throw new Error(`no category named "${category}"`)
      await correctMovement(user.id, (await movementOf(user.id, movement)).id, { categoryId: found.id })
    },
    async attachMovementToMonth({ movement, month }) {
      await correctMovement(user.id, (await movementOf(user.id, movement)).id, { accrualMonth: month })
    },
    async readMovements({ account, actor, category, activity, sort, direction, ...stated }) {
      const [accounts, actors, categories, activities, { reading }] = await Promise.all([
        listAccounts(user.id),
        listActors(user.id),
        listCategories(user.id),
        listActivities(user.id),
        preferences(await contextFor(user.id), {}),
      ])
      const movements = await listMovements(user.id, {
        reading,
        ...stated,
        ...(account ? { accountId: idOf(accounts, account) } : {}),
        ...(actor ? { actorId: idOf(actors, actor) } : {}),
        ...(category === undefined ? {} : { categoryId: category && idOf(categories, category) }),
        ...(activity === undefined ? {} : { activityId: activity && idOf(activities, activity) }),
        sort: resolveSort(MOVEMENT_SORTS, DEFAULT_MOVEMENT_SORT, sort, direction),
      })
      const name = new Map([...actors, ...accounts].map((e) => [e.id, e.name]))
      return movements.map((m) => ({
        on: m.happenedOn,
        counterparty:
          name.get(
            (m.kind === 'transfer' ? m.targetAccountId : (m.sourceActorId ?? m.targetActorId)) ?? '',
          ) ?? '?',
        amount: eur(m.amount),
      }))
    },
    async readMovementLinks(movement) {
      const m = await movementOf(user.id, movement)
      const expense = m.refundsMovementId ? await readMovement(user.id, m.refundsMovementId) : null
      const commitmentId =
        m.commitmentId ?? m.reservesCommitmentId ?? m.refundsCommitmentId ?? expense?.commitmentId ?? null
      const [activities, commitments, invoices] = await Promise.all([
        listActivities(user.id),
        listCommitments(user.id, false),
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
