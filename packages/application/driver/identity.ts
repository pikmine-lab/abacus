import { randomBytes } from 'node:crypto'
import { authIssuer, PREREGISTERED_CLIENT_IDS } from '@abacus/auth/oauth'
import { DomainError } from '@abacus/core/domain/errors'
import { directsToSignIn, type Steps } from '@abacus/use-case-language'
import {
  accounts as accountsOf,
  commitments as commitmentsOf,
  contextFor,
  correctMovement,
  createAccount,
  createActor,
  createSubscription,
  declareMovement,
  editCommitment,
  listActors,
  movements,
  Refusal,
} from '../src/index.ts'
import type { PreparationContext } from './context.ts'

/** A refusal of the back, as the case reads it; anything else is not one. */
async function refusedOr(gesture: () => Promise<unknown>): Promise<'corrected' | 'refused'> {
  try {
    await gesture()
    return 'corrected'
  } catch (error) {
    if (error instanceof Refusal || error instanceof DomainError) return 'refused'
    throw error
  }
}

export function identitySteps({ user, mcpUrl, webUrl }: PreparationContext): Partial<Steps> {
  // Who the other person of a case is, by what they declared: only the back knows.
  const owners = new Map<string, string>()
  // Each renewal hands out a new refresh token and retires the one it used.
  let refreshToken = user.refreshToken
  return {
    async someoneElseDeclares({ account, amount, payee, on, subscription }) {
      // Loaded when used: the auth module needs the suite's addresses to load.
      const { auth } = await import('@abacus/auth')
      const { user: other } = await auth.api.signUpEmail({
        body: {
          name: 'Dominique',
          email: `other-${randomBytes(6).toString('hex')}@test.local`,
          password: `pw-${randomBytes(12).toString('hex')}`,
        },
      })
      const person = await contextFor(other.id)
      const created = await createAccount(person, { name: account, behavior: 'payment' })
      const actor = await createActor(person, { name: payee })
      const { movement } = await declareMovement(person, {
        happenedOn: on,
        ...amount,
        sourceAccountId: created.id,
        targetActor: { id: actor.id },
      })
      const { commitment } = await createSubscription(person, {
        label: subscription,
        actor: { id: actor.id },
        accountId: created.id,
        amount: '10',
        periodUnit: 'month',
        firstDueOn: '2026-07-01',
      })
      owners.set(movement.id, other.id)
      return { account, movementId: movement.id, commitmentId: commitment.id }
    },
    async readSomeoneElses({ movementId, commitmentId }) {
      const other = owners.get(movementId)
      if (!other) throw new Error(`no other person declared the movement ${movementId}`)
      const person = await contextFor(other)
      const [movement] = (await movements(person, { ids: [movementId] })).movements
      const { commitments } = await commitmentsOf(person, { activeOnly: false })
      const commitment = commitments.find((c) => c.id === commitmentId)
      if (!movement || !commitment) throw new Error('the other person lost what they declared')
      return { amount: movement.amount, commitment: commitment.label }
    },
    async readMovementCounterparties() {
      const context = await contextFor(user.id)
      const names = new Map((await listActors(context, {})).actors.map((a) => [a.id, a.name]))
      const accounts = new Map((await accountsOf(context, {})).map((a) => [a.id, a.name]))
      return (await movements(context, {})).movements.map((m) =>
        m.kind === 'transfer'
          ? (accounts.get(m.targetAccountId as string) as string)
          : (names.get((m.sourceActorId ?? m.targetActorId) as string) as string),
      )
    },
    async correctSomeoneElsesMovement(movementId, amount) {
      const person = await contextFor(user.id)
      return refusedOr(() => correctMovement(person, { id: movementId, amount: amount.amount }))
    },
    async correctSomeoneElsesCommitment(commitmentId, label) {
      const person = await contextFor(user.id)
      return refusedOr(() => editCommitment(person, { id: commitmentId, label }))
    },
    async readConnectedApps() {
      const { listAuthorizations } = await import('@abacus/auth/authorizations')
      const authorizations = await listAuthorizations(user.id, new Headers({ cookie: user.cookie }))
      return authorizations.map(({ name, domain }) => ({ name, domain }))
    },
    async connectedAppRenews() {
      // As the application the case signed in with renews its access, from an address of its own.
      const [a, b, c] = randomBytes(3)
      const response = await fetch(`${authIssuer(webUrl)}/oauth2/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': `10.${a}.${b}.${c}`,
        },
        body: new URLSearchParams({
          client_id: PREREGISTERED_CLIENT_IDS.cursor,
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          resource: mcpUrl,
        }),
      })
      if (!response.ok) return 'refused'
      refreshToken = ((await response.json()) as { refresh_token: string }).refresh_token
      return 'renews'
    },
    async connectedAppReaches() {
      // A call any MCP client makes first, with the token the case signed in with.
      const response = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${user.accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'probe', version: '0' },
          },
        }),
      })
      if (response.status !== 401) return 'reaches'
      return (await directsToSignIn(response)) ? 'sent-to-sign-in' : 'refused'
    },
    async readAccountNames() {
      return (await accountsOf(await contextFor(user.id), {})).map((a) => a.name)
    },
  }
}
