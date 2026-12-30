import { directsToSignIn, type Steps } from '@abacus/use-case-language'
import { type McpContext, ToolRefusal } from './context.ts'
import { everyMovement } from './ledger.ts'

/** A refusal of the server, as the case reads it; any other failure is not one. */
async function refusedOr(gesture: () => Promise<unknown>): Promise<'corrected' | 'refused'> {
  try {
    await gesture()
    return 'corrected'
  } catch (error) {
    if (error instanceof ToolRefusal) return 'refused'
    throw error
  }
}

export function identitySteps(ctx: McpContext): Partial<Steps> {
  const { url, call } = ctx
  return {
    async comeAnonymously() {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      if (await directsToSignIn(response)) return 'sent-to-sign-in'
      return response.status === 401 ? 'refused' : 'let-in'
    },
    async readAccountNames() {
      const { accounts } = await call<{ accounts: { name: string }[] }>('manage_accounts', { action: 'list' })
      return accounts.map((a) => a.name)
    },
    async readMovementCounterparties() {
      return (await everyMovement<{ counterparty: string }>(ctx, {})).map((m) => m.counterparty)
    },
    async correctSomeoneElsesMovement(movementId, amount) {
      return refusedOr(() =>
        call('fix_movement', { movement: movementId, action: 'correct', amount: Number(amount.amount) }),
      )
    },
    async correctSomeoneElsesCommitment(commitmentId, label) {
      return refusedOr(() => call('update_commitment', { commitment: commitmentId, label }))
    },
  }
}
