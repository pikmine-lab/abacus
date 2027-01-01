import { eur, type Steps } from '@abacus/use-case-language'
import { type Arguments, type McpContext, refusalOf } from './context.ts'

type MovementRef = Parameters<Steps['deleteMovement']>[0]
type MovementFilter = Parameters<Steps['readMovements']>[0]

/** A line of the history, as far as a list goes. */
interface Line {
  date: string
  counterparty: string
  amount: number
}

const lineOf = (m: Line) => ({ on: m.date, counterparty: m.counterparty, amount: eur(m.amount.toFixed(2)) })

/** A filter as the history takes it. */
const selectionOf = ({ category, activity, sort, ...stated }: MovementFilter): Arguments => ({
  ...stated,
  ...(category === undefined ? {} : { category: category ?? 'none' }),
  ...(activity === undefined ? {} : { activity: activity ?? 'none' }),
  ...(sort ? { sortBy: sort } : {}),
})

/** A movement as the history lists it, with the claims of an advance. */
export interface ListedMovement {
  id: string
  counterparty?: string
  claims?: {
    claimId: string
    debtor: string
    owed: number
    refunded: number
    state: 'open' | 'settled' | 'written_off'
  }[]
  drawnFromReserve?: number
  activity?: string
  commitment?: string
  invoice?: { reference?: string; issuedOn: string }
  origin?: 'commitment' | 'balanceCheck'
}

/** One answer of the history, and what asks for the lines that follow it, when some do. */
export interface MovementPage<Movement> {
  movements: Movement[]
  next?: string
}

/** Every movement of a selection: the history is asked again, as its tool says, while lines remain. */
export async function everyMovement<Movement>(
  { call }: McpContext,
  selection: Arguments,
): Promise<Movement[]> {
  const movements: Movement[] = []
  let after: string | undefined
  do {
    const page: MovementPage<Movement> = await call('list_movements', {
      ...selection,
      ...(after && { after }),
    })
    movements.push(...page.movements)
    after = page.next
  } while (after)
  return movements
}

/** The movement a case points at, found in the history of its day. */
export async function movementOf(
  ctx: McpContext,
  { counterparty, on }: MovementRef,
): Promise<ListedMovement> {
  const movements = await everyMovement<ListedMovement>(ctx, { from: on, to: on })
  const found = movements.find((m) => m.counterparty === counterparty)
  if (!found) throw new Error(`no movement with "${counterparty}" on ${on}`)
  return found
}

/** The claim of a person on an expense, as its history carries it. */
export async function claimIdOf(
  ctx: McpContext,
  { expense, debtor }: { expense: MovementRef; debtor: string },
): Promise<string> {
  const claim = (await movementOf(ctx, expense)).claims?.find((c) => c.debtor === debtor)
  if (!claim) throw new Error(`${debtor} owes nothing on "${expense.counterparty}" of ${expense.on}`)
  return claim.claimId
}

/** The first and last day of a month, "YYYY-MM". */
function monthBounds(month: string): { from: string; to: string } {
  const [year, monthOfYear] = month.split('-').map(Number) as [number, number]
  const last = new Date(Date.UTC(year, monthOfYear, 0)).getUTCDate()
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` }
}

export function ledgerSteps(ctx: McpContext): Partial<Steps> {
  const { call, batch } = ctx
  // The person names each counterparty on purpose: it is created if new.
  const declare = (movement: Record<string, unknown>) =>
    batch('declare_movements', { movements: [movement], createUnknownActors: true })
  /** The list being read a page at a time: its selection, and where its rest starts. */
  let reading: { selection: Arguments; next?: string } | undefined
  const readPage = async (selection: Arguments, after?: string) => {
    const { movements, next } = await call<MovementPage<Line>>('list_movements', {
      ...selection,
      ...(after && { after }),
    })
    reading = { selection, next }
    return movements.map(lineOf)
  }

  return {
    async declareExpense({ account, amount, payee, on }) {
      await declare({ type: 'expense', date: on, amount: Number(amount.amount), account, actor: payee })
    },
    async declareIncome({ account, amount, payer, on }) {
      await declare({ type: 'income', date: on, amount: Number(amount.amount), account, actor: payer })
    },
    async declareTransfer({ from, to, amount, on }) {
      await declare({
        type: 'transfer',
        date: on,
        amount: Number(amount.amount),
        account: from,
        toAccount: to,
      })
    },
    async declareSharedExpense({ account, amount, payee, on, shares, refundedNow }) {
      await declare({
        type: 'expense',
        date: on,
        amount: Number(amount.amount),
        account,
        actor: payee,
        expectedRefunds: shares.map((s) => ({ from: s.debtor, amount: Number(s.amount.amount) })),
        alreadyRefunded: refundedNow,
      })
    },
    async declareRefund({ account, amount, debtor, on, refunds }) {
      await declare({
        type: 'income',
        date: on,
        amount: Number(amount.amount),
        account,
        actor: debtor,
        refundsMovementId: (await movementOf(ctx, refunds)).id,
      })
    },
    async declareClaimPayment({ account, amount, payer, on, claim }) {
      const claimId = await claimIdOf(ctx, claim)
      return refusalOf(
        declare({ type: 'income', date: on, amount: Number(amount.amount), account, actor: payer, claimId }),
      )
    },
    async linkRefund({ refund, refunds }) {
      await call('fix_movement', {
        movement: (await movementOf(ctx, refund)).id,
        action: 'correct',
        refundsMovementId: (await movementOf(ctx, refunds)).id,
      })
    },
    async correctMovementAmount({ movement, amount }) {
      await call('fix_movement', {
        movement: (await movementOf(ctx, movement)).id,
        action: 'correct',
        amount: Number(amount.amount),
      })
    },
    async deleteMovement(movement) {
      await call('fix_movement', { movement: (await movementOf(ctx, movement)).id, action: 'delete' })
    },
    async unlinkRefund(refund) {
      await call('fix_movement', {
        movement: (await movementOf(ctx, refund)).id,
        action: 'correct',
        refundsMovementId: 'none',
      })
    },
    async readNetSpent({ payee, month }) {
      const { rows } = await call<{ rows: { net: number }[] }>('analyze_flows', {
        ...monthBounds(month),
        groupBy: 'actor',
        actor: payee,
      })
      return eur((rows[0]?.net ?? 0).toFixed(2))
    },
    async readListedReturns(expense) {
      const { claims = [], drawnFromReserve } = await movementOf(ctx, expense)
      const over = claims.filter((c) => c.state !== 'open')
      const refunded = over.reduce((sum, c) => sum + c.refunded, 0)
      return {
        ...(over.length > 0 ? { refunded: eur(refunded.toFixed(2)) } : {}),
        ...(drawnFromReserve === undefined ? {} : { drawn: eur(drawnFromReserve.toFixed(2)) }),
      }
    },
    async readMovements(filter) {
      return (await everyMovement<Line>(ctx, selectionOf(filter))).map(lineOf)
    },
    async readFirstMovements(filter) {
      return readPage(selectionOf(filter))
    },
    async readNextMovements() {
      if (!reading) throw new Error('no list is being read')
      return reading.next ? readPage(reading.selection, reading.next) : []
    },
    async readMovementLinks(movement) {
      const { activity, commitment, invoice, origin } = await movementOf(ctx, movement)
      if (invoice && !invoice.reference)
        throw new Error(`the invoice of ${movement.counterparty} has no reference`)
      return {
        ...(activity ? { activity } : {}),
        ...(commitment ? { commitment } : {}),
        ...(invoice ? { invoice: invoice.reference } : {}),
        ...(origin ? { origin } : {}),
      }
    },
  }
}
