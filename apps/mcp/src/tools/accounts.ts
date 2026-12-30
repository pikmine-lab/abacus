import {
  type Context,
  closeAccount,
  createAccount,
  decimalText,
  editAccount,
  reopenAccount,
} from '@abacus/application'
import { resolveSort } from '@abacus/core/domain/sort'
import {
  ACCOUNT_SORTS,
  DEFAULT_ACCOUNT_SORT,
  listAccounts,
  sortAccounts,
} from '@abacus/core/services/accounts'
import { latestCheck } from '@abacus/core/services/balanceChecks'
import { listActivities, listActivityAccounts } from '@abacus/core/services/catalog'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { requireAccountByName } from '../resolve.ts'
import { clearable, fail, isoDate, ok, orderedBy, run, sortDirection } from './shared.ts'

export function registerAccountTools(server: McpServer, context: Context): void {
  const { userId } = context
  server.registerTool(
    'manage_accounts',
    {
      description:
        'Manages the user\'s accounts. Actions: list (with balances as of today: a movement dated later, such as a deferred-card purchase the bank has not debited yet, is not in them), create (behavior: payment = current account carrying daily spending, savings = savings book, investment = brokerage/crypto), update (correct the name, the institution, the behavior or the opening), close (the account keeps its history, it just stops accepting later movements), reopen (undo a close). An account that already existed before this ledger is declared with the money it already held: openingBalance on openedOn, never as a movement from an invented actor, which would show as a huge income that never happened. That opening is not a flow: no analysis counts it, and every balance starts from it, so the first balance check reports no gap. An account is never attached to an activity from here: an account exists before the activities that use it, and several of them may live on the same one, so it is the activity that declares what it lives on (manage_activities, accounts). Each listed account answers with the activities living on it, if any. Accounts mirror the user\'s real banking setup: never create one without an explicit request, and correct a wrong one rather than adding a second, since closing and recreating would mean redeclaring its whole history. Every listed account carries lastCheckedOn, the day its balance was last confronted with reality: sortBy: checked puts the stalest first, which is how "what should I point" is answered, and the answer repeats the order used.',
      inputSchema: z.object({
        action: z.enum(['list', 'create', 'update', 'close', 'reopen']),
        name: z
          .string()
          .optional()
          .describe('Every action except list: the account, by name (e.g. "Fortuneo checking")'),
        newName: z.string().optional().describe('update: the corrected name'),
        behavior: z.enum(['payment', 'savings', 'investment']).optional().describe('create/update'),
        institution: z
          .string()
          .optional()
          .describe('create/update: institution, free text, or "none" to clear it'),
        openingBalance: z
          .number()
          .optional()
          .describe(
            'create/update: what the account already held when the user started declaring, in euros. Negative if it was overdrawn. On an investment account this is the cash only; the positions already held are declared with record_investment_operations, as purchases at their real price and date. Requires openedOn.',
          ),
        openedOn: isoDate
          .optional()
          .describe(
            'create/update: the day the account opened, which is the day its opening balance counts from',
          ),
        closedOn: isoDate.optional().describe('close: defaults to today'),
        sortBy: z
          .enum(['name', 'balance', 'checked'])
          .optional()
          .describe(
            'list: what the list is ordered on. name (default), balance (biggest first), checked (the account whose balance check is oldest first, never checked ahead of them all)',
          ),
        direction: sortDirection,
      }),
    },
    async (a) =>
      run(async () => {
        if (a.action === 'list') {
          const sort = resolveSort(ACCOUNT_SORTS, DEFAULT_ACCOUNT_SORT, a.sortBy, a.direction)
          const [accounts, activities, links] = await Promise.all([
            listAccounts(userId),
            listActivities(userId),
            listActivityAccounts(userId),
          ])
          const activityName = new Map(activities.map((act) => [act.id, act.name]))
          // An account carries as many activities as live on it, so the answer
          // says all of them: naming one would hide the sharing, which is
          // exactly what changes how its balance may be read.
          const livingOn = (accountId: string) =>
            links
              .filter((l) => l.accountId === accountId)
              .map((l) => activityName.get(l.activityId)!)
              .sort()
          // The day each one was last pointed comes along: it is what "checked"
          // ranks on, and an order whose criterion the answer does not show
          // could not be checked by whoever reads it.
          const checked = await Promise.all(
            accounts.map(async (account) => ({
              account,
              lastCheckedOn: (await latestCheck(userId, account.id))?.check.checkedOn ?? null,
            })),
          )
          return ok({
            order: orderedBy(sort),
            accounts: sortAccounts(checked, sort).map(({ account: acc, lastCheckedOn }) => {
              const living = livingOn(acc.id)
              return {
                name: acc.name,
                behavior: acc.behavior,
                institution: acc.institution ?? undefined,
                activities: living.length > 0 ? living : undefined,
                balance: Number(acc.balance),
                openingBalance: Number(acc.openingBalance) || undefined,
                openedOn: acc.openedOn ?? undefined,
                closedOn: acc.closedOn ?? undefined,
                lastCheckedOn: lastCheckedOn ?? 'never checked',
              }
            }),
          })
        }
        const openingBalance = a.openingBalance === undefined ? undefined : decimalText(a.openingBalance)
        if (!a.name) return fail(`${a.action} requires name.`)
        if (a.action === 'create') {
          if (!a.behavior) return fail('create requires behavior (payment, savings or investment).')
          const account = await createAccount(context, {
            name: a.name,
            behavior: a.behavior,
            institution: a.institution || null,
            openingBalance,
            openedOn: a.openedOn ?? null,
          })
          return ok({ accountId: account.id, name: account.name })
        }
        const account = await requireAccountByName(userId, a.name)
        if (a.action === 'update') {
          const updated = await editAccount(context, {
            id: account.id,
            name: a.newName,
            institution: a.institution === '' ? null : clearable(a.institution),
            behavior: a.behavior,
            openingBalance,
            openedOn: a.openedOn,
          })
          return ok({
            accountId: updated.id,
            name: updated.name,
            behavior: updated.behavior,
            institution: updated.institution ?? undefined,
            openingBalance: Number(updated.openingBalance.amount) || undefined,
            openedOn: updated.openedOn ?? undefined,
          })
        }
        if (a.action === 'reopen') {
          const reopened = await reopenAccount(context, { id: account.id })
          return ok({ accountId: reopened.id, name: reopened.name, closedOn: null })
        }
        const closed = await closeAccount(context, { id: account.id, closedOn: a.closedOn })
        return ok({ accountId: closed.id, closedOn: closed.closedOn })
      }),
  )
}
