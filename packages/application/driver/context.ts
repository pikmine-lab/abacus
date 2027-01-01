import type { CaseUser, Money } from '@abacus/use-case-language'
import { accounts, contextFor, createActor, listActors, Refusal, type RefusalCode } from '../src/index.ts'

/** What every preparation step module gets: the case user, and lookups by the names a case uses. */
export interface PreparationContext {
  user: CaseUser
  accountId(name: string): Promise<string>
  /** The actor of that name, created when the user has none yet. */
  actorId(name: string): Promise<string>
  /** The MCP endpoint the suite serves, for what a client of it does. */
  mcpUrl: string
  /** The web app the suite serves, which is also the MCP's authorization server. */
  webUrl: string
}

export const amountOf = (money: Money) => Number(money.amount)

/** The code a gesture is refused with, null once it is done. Any other failure is thrown. */
export async function refusalOf(gesture: () => Promise<void>): Promise<RefusalCode | null> {
  try {
    await gesture()
    return null
  } catch (error) {
    if (error instanceof Refusal) return error.code
    throw error
  }
}

export function preparationContext(user: CaseUser, mcpUrl: string, webUrl: string): PreparationContext {
  return {
    user,
    mcpUrl,
    webUrl,
    async accountId(name) {
      const account = (await accounts(await contextFor(user.id), {})).find((a) => a.name === name)
      if (!account) throw new Error(`no account named "${name}"`)
      return account.id
    },
    async actorId(name) {
      const context = await contextFor(user.id)
      const actor = (await listActors(context, {})).actors.find((a) => a.name === name)
      return actor ? actor.id : (await createActor(context, { name })).id
    },
  }
}
