import type { Account } from '../../domain/types.ts'
import { compact, type Executor } from '../client.ts'

export interface NewAccount {
  userId: string
  name: string
  institution?: string | null
  behavior: Account['behavior']
  currency?: string
  openingBalance?: number
  openedOn?: string | null
}

export async function insertAccount(tx: Executor, row: NewAccount): Promise<Account> {
  const [account] = await tx<Account[]>`insert into account ${tx(compact(row))} returning *`
  return account!
}

export async function getAccount(tx: Executor, userId: string, id: string): Promise<Account | undefined> {
  const [account] = await tx<Account[]>`select * from account where user_id = ${userId} and id = ${id}`
  return account
}

export async function setAccountClosedOn(
  tx: Executor,
  userId: string,
  id: string,
  closedOn: string | null,
): Promise<Account | undefined> {
  const [account] = await tx<Account[]>`
    update account set closed_on = ${closedOn}, updated_at = now()
    where user_id = ${userId} and id = ${id}
    returning *
  `
  return account
}

export async function updateAccountRow(
  tx: Executor,
  userId: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<Account | undefined> {
  const [account] = await tx<Account[]>`
    update account set ${tx(patch)}, updated_at = now()
    where user_id = ${userId} and id = ${id}
    returning *
  `
  return account
}

/** What makes an investment account's behavior irreversible. */
export async function countInvestmentOperations(tx: Executor, accountId: string): Promise<number> {
  const [row] = await tx<{ count: string }[]>`
    select count(*) as count from investment_operation where account_id = ${accountId}
  `
  return Number(row!.count)
}
