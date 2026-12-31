import * as ledger from '@abacus/ledger'
import type { HistoryFetcher } from '@abacus/market'
import { type CalendarDate, decimalText } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import { compact, db, type Executor } from '../src/db/client.ts'
import { type ClientTermsEdit, setClientTerms } from '../src/services/clientTerms.ts'
import { currentDayOf as dayOf } from '../src/services/day.ts'
import { writeAtRates } from '../src/services/fx.ts'
import {
  type LinkFilters,
  linkedIds,
  linkOthers,
  mirrorRecovery,
  type OtherLinks,
  otherLinksOf,
  relinkOthers,
} from '../src/services/movementLinks.ts'

/**
 * What the tests of core declare before they read: the accounts, the actors,
 * the cards and the movements the ledger keeps, with amounts as numbers. Each
 * function hands its input to the ledger, what others owe of it to the module of
 * the recoveries, and ties what core still ties to it. No rule is written or
 * proven here: a rule of a module is tested there, a rule of a whole gesture at
 * its entry.
 */

type NewAccount = Omit<ledger.NewAccount, 'openingBalance' | 'openedOn'> & {
  userId: string
  openingBalance?: number
  openedOn?: string
}

export async function createAccount({ userId, openingBalance, openedOn, ...input }: NewAccount) {
  return await ledger.createAccount(db(), userId, {
    ...input,
    ...(openingBalance !== undefined && { openingBalance: decimalText(openingBalance) }),
    ...(openedOn !== undefined && { openedOn: openedOn as CalendarDate }),
  })
}

export async function listAccounts(userId: string) {
  return await ledger.listAccounts(db(), userId, await dayOf(userId))
}

export async function closeAccount(userId: string, id: string) {
  return await ledger.closeAccount(db(), userId, id, await dayOf(userId))
}

export async function createCategory(userId: string, name: string, groupLabel?: string) {
  return await ledger.createCategory(db(), userId, { name, groupLabel })
}

export async function createCard(userId: string, input: ledger.CardInput) {
  return await db().begin((tx) => ledger.createCard(tx, userId, input))
}

export async function confirmStatement(userId: string, id: string, debitedOn: string) {
  const today = await dayOf(userId)
  return await db().begin((tx) => ledger.confirmStatement(tx, userId, id, debitedOn as CalendarDate, today))
}

export async function recordBalanceCheck(userId: string, accountId: string, balance: number, on?: string) {
  const checkedOn = (on ?? (await dayOf(userId))) as CalendarDate
  const input = { accountId, declaredBalance: decimalText(balance), checkedOn }
  const check = await db().begin((tx) => ledger.recordBalanceCheck(tx, userId, input))
  return { check, gap: Number(check.gap) }
}

export async function createActor(userId: string, input: ledger.NewActor & ClientTermsEdit) {
  return await db().begin(async (tx) => {
    const actor = await ledger.createActor(tx, userId, input)
    return { ...actor, ...(await setClientTerms(tx, userId, actor.id, input)) }
  })
}

export async function editActor(userId: string, id: string, input: ledger.ActorEdit & ClientTermsEdit) {
  const { activityId, invoiceVatRate, invoiceWithholdingRate, ...edit } = input
  return await db().begin(async (tx) => {
    const actor = await ledger.editActor(tx, userId, id, edit)
    const terms = { activityId, invoiceVatRate, invoiceWithholdingRate }
    return { ...actor, ...(await setClientTerms(tx, userId, id, terms)) }
  })
}

type Money = 'happenedOn' | 'amount' | 'eurAmount'

/** What an income pays back, or the commitment it was received for. */
interface Recovery {
  refundsShareId?: string | null | undefined
  refundsMovementId?: string | undefined
  reservesCommitmentId?: string | undefined
}

export type NewMovement = {
  [K in Exclude<keyof ledger.MovementInput, Money>]?: ledger.MovementInput[K] | undefined
} & {
  happenedOn: string
  amount: number
  eurAmount?: number | undefined
  /** Who owes what of an expense. */
  refundShares?: { debtorActorId: string; amount: number }[] | undefined
} & Recovery &
  OtherLinks

export type MovementCorrection = {
  [K in Exclude<keyof ledger.MovementEdit, Money>]?: ledger.MovementEdit[K]
} & {
  happenedOn?: string
  amount?: number
  eurAmount?: number
} & Pick<Recovery, 'refundsShareId'> &
  Omit<OtherLinks, 'commitmentId'>

/** What was said of a movement, to the ledger on one side and to what ties it on the other. */
function sides<T>(said: Partial<NewMovement> | MovementCorrection) {
  const { activityId, vatAmount, invoiceId, commitmentId, ...rest } = said as Partial<NewMovement>
  const { refundsShareId, refundsMovementId, reservesCommitmentId, refundShares, ...money } = rest
  const { amount, eurAmount } = money
  return {
    money: compact({
      ...money,
      amount: amount === undefined ? undefined : decimalText(amount),
      eurAmount: eurAmount === undefined ? undefined : decimalText(eurAmount),
    }) as T,
    others: { activityId, vatAmount, invoiceId, commitmentId },
    income: compact({
      refund: refundsShareId
        ? { shareId: refundsShareId }
        : refundsMovementId
          ? { movementId: refundsMovementId }
          : refundsShareId,
      reservesCommitmentId,
    }) as recoveries.IncomeSaid,
    owed: refundShares?.map((share) => ({ ...share, amount: decimalText(share.amount) })),
  }
}

/** Records what an income pays back or was received for, in the module and on the columns core still reads. */
async function tieIncome(
  tx: Executor,
  userId: string,
  movement: ledger.LedgerMovement,
  said: recoveries.IncomeSaid,
  paysInvoice: boolean,
  before?: ledger.LedgerMovement,
) {
  const facts = { paysInvoice, ...(before && { before }) }
  const { links, changed } = await recoveries.tieIncome(tx, userId, movement, said, facts)
  if (changed) await mirrorRecovery(tx, movement.id, links)
}

export async function declareMovement(userId: string, input: NewMovement, history?: HistoryFetcher) {
  const { money, others, income, owed } = sides<ledger.MovementInput>(input)
  return await writeAtRates(
    () => ledger.rateNeedsOf(money),
    history,
    async (tx, rates) => {
      const movement = await ledger.declareMovement(tx, userId, money, rates)
      await tieIncome(tx, userId, movement, income, Boolean(input.invoiceId))
      const links = await linkOthers(tx, userId, movement, others)
      if (owed) await recoveries.setMovementShares(tx, userId, movement, owed)
      return { ...movement, ...links }
    },
  )
}

export async function correctMovement(
  userId: string,
  id: string,
  input: MovementCorrection,
  history?: HistoryFetcher,
) {
  const { money, others, income } = sides<ledger.MovementEdit>(input)
  return await writeAtRates(
    (sql) => ledger.correctionRateNeeds(sql, userId, id, money),
    history,
    async (tx, rates) => {
      const [before] = await ledger.getMovements(tx, userId, [id])
      const movement = await ledger.correctMovement(tx, userId, id, money, rates)
      await tieIncome(tx, userId, movement, income, false, before)
      return { ...movement, ...(await relinkOthers(tx, userId, movement, others)) }
    },
  )
}

/** The income that brings back all that is left of the one share of an expense. */
export async function refundShare(userId: string, expenseId: string, on: string) {
  return await db().begin(async (tx) => {
    const [share] = await recoveries.sharesOn(tx, userId, { movementIds: [expenseId] })
    const said = await recoveries.refundDefaults(
      tx,
      userId,
      share!.id,
      { on: on as CalendarDate },
      await dayOf(userId, tx),
    )
    const movement = await ledger.declareMovement(tx, userId, said)
    await tieIncome(tx, userId, movement, { refund: { shareId: share!.id } }, false)
    return { ...movement, ...(await linkOthers(tx, userId, movement, {})) }
  })
}

/** What was still owed on the one share of an expense will never come back. */
export async function closeShare(userId: string, expenseId: string) {
  await db().begin(async (tx) => {
    const [share] = await recoveries.sharesOn(tx, userId, { movementIds: [expenseId] })
    await recoveries.closeShare(tx, userId, share!.id)
  })
}

export async function deleteMovement(userId: string, id: string) {
  await db().begin(async (tx) => {
    await recoveries.releaseMovement(tx, userId, id)
    await ledger.deleteMovement(tx, userId, id)
  })
}

type MovementFilters = Omit<ledger.MovementFilters, 'from' | 'to' | 'among' | 'except'> &
  LinkFilters & { from?: string; to?: string }

async function selected(userId: string, filters: MovementFilters): Promise<ledger.MovementFilters> {
  const { activityId, commitmentId, advances, refundsShareIds, uncategorised, unlinked, ...rest } = filters
  const links = { activityId, commitmentId, advances, refundsShareIds, uncategorised, unlinked }
  return {
    ...(rest as ledger.MovementFilters),
    ...(await linkedIds(db(), userId, compact(links) as LinkFilters)),
  }
}

/** The movements a selection keeps, newest first, each with the links core keeps: at most 500 of them. */
export async function listMovements(userId: string, filters: MovementFilters = {}) {
  const page = { sort: ledger.DEFAULT_MOVEMENT_SORT, limit: 500 }
  const { movements } = await ledger.listMovements(db(), userId, await selected(userId, filters), page)
  const links = await otherLinksOf(
    db(),
    userId,
    movements.map((m) => m.id),
  )
  return movements.map((m) => ({ ...m, ...links.get(m.id)! }))
}

export async function selectionTotals(userId: string, filters: MovementFilters) {
  return await ledger.selectionTotals(db(), userId, await selected(userId, filters))
}
