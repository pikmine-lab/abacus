import type { Account } from '../../domain/types.ts'
import type { Executor } from '../client.ts'

export async function getAccount(tx: Executor, userId: string, id: string): Promise<Account | undefined> {
  const [account] = await tx<Account[]>`select * from account where user_id = ${userId} and id = ${id}`
  return account
}
