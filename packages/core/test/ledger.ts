import * as ledger from '@abacus/ledger'
import type { HistoryFetcher } from '@abacus/market'
import { type CalendarDate, decimalText } from '@abacus/platform'
import { db } from '../src/db/client.ts'
import { type ClientTermsEdit, setClientTerms } from '../src/services/clientTerms.ts'
import { currentDayOf } from '../src/services/day.ts'
import { writeAtRates } from '../src/services/fx.ts'
import {
  type DeclareMovementInput,
  declareMovementIn,
  deleteMovementIn,
  rateNeedsOf,
} from '../src/services/movements.ts'

/**
 * What the tests of core declare before they read: the accounts, the actors,
 * the cards and the movements the ledger keeps, with amounts as numbers. Each
 * function hands its input to the ledger, and ties what core still ties to it.
 * No rule is written or proven here: a rule of the ledger is tested in its
 * module, a rule of a whole gesture at its entry.
 */

const dayOf = async (userId: string) => (await currentDayOf(userId)) as CalendarDate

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

export async function declareMovement(userId: string, input: DeclareMovementInput, history?: HistoryFetcher) {
  return await writeAtRates(
    () => rateNeedsOf(input),
    history,
    (tx, rates) => declareMovementIn(tx, userId, input, rates),
  )
}

export async function deleteMovement(userId: string, id: string) {
  await db().begin((tx) => deleteMovementIn(tx, userId, id))
}
