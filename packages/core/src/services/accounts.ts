import {
  listAccounts as accountsWithBalance,
  closeAccount as closeLedgerAccount,
  createAccount as createLedgerAccount,
  editAccount as editLedgerAccount,
  type AccountEdit as LedgerAccountEdit,
  reopenAccount as reopenLedgerAccount,
} from '@abacus/ledger'
import { type CalendarDate, decimalText } from '@abacus/platform'
import { compact, db } from '../db/client.ts'
import { throughModule } from '../domain/errors.ts'
import type { Account, AccountBehavior } from '../domain/types.ts'
import { currentDayOf } from './day.ts'

/**
 * The accounts are kept by the ledger, which holds their rules and their
 * balance: what is left here is the form their callers still use.
 */
export {
  ACCOUNT_SORTS,
  type AccountSortField,
  type CheckedAccount,
  DEFAULT_ACCOUNT_SORT,
  sortAccounts,
} from '@abacus/ledger/vocabulary'

export interface NewAccount {
  userId: string
  name: string
  institution?: string | null
  behavior: AccountBehavior
  currency?: string
  openingBalance?: number
  openedOn?: string | null
}

/** Fields a correction may touch; anything absent keeps its current value. */
export interface AccountEdit {
  name?: string
  institution?: string | null
  behavior?: AccountBehavior
  openingBalance?: number
  openedOn?: string | null
}

/** The same fields as the ledger takes them: an absent key instead of `undefined`, the amount as a text. */
function ledgerFields(input: AccountEdit): LedgerAccountEdit {
  const { openingBalance, ...rest } = input
  return compact({
    ...rest,
    openingBalance: openingBalance === undefined ? undefined : decimalText(openingBalance),
  }) as LedgerAccountEdit
}

export async function createAccount(input: NewAccount): Promise<Account> {
  const { userId, name, behavior, currency, ...rest } = input
  return await throughModule(() =>
    createLedgerAccount(db(), userId, {
      ...ledgerFields(rest),
      name,
      behavior,
      ...(currency !== undefined && { currency }),
    }),
  )
}

export async function listAccounts(userId: string): Promise<(Account & { balance: string })[]> {
  const sql = db()
  return await accountsWithBalance(sql, userId, (await currentDayOf(userId, sql)) as CalendarDate)
}

export async function editAccount(userId: string, id: string, input: AccountEdit): Promise<Account> {
  return await throughModule(() => db().begin((tx) => editLedgerAccount(tx, userId, id, ledgerFields(input))))
}

/** Closed today when no day is given. */
export async function closeAccount(userId: string, id: string, closedOn?: string): Promise<Account> {
  const sql = db()
  const on = (closedOn ?? (await currentDayOf(userId, sql))) as CalendarDate
  return await throughModule(() => closeLedgerAccount(sql, userId, id, on))
}

export async function reopenAccount(userId: string, id: string): Promise<Account> {
  return await throughModule(() => reopenLedgerAccount(db(), userId, id))
}
