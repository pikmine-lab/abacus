import {
  accounts as accountsOf,
  balanceChecks,
  type Context,
  correctBalanceCheck,
  decimalText,
  deleteBalanceCheck,
  recordBalanceCheck,
  settleCheckGap,
} from '@abacus/application'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { requireAccountByName, requireActorByName, requireCategoryByName } from '../resolve.ts'
import { clearable, fail, freeNote, isoDate, ok, run } from './shared.ts'

export function registerBalanceCheckTools(server: McpServer, context: Context): void {
  const { userId } = context
  server.registerTool(
    'record_balance_check',
    {
      description:
        'Checks an account against reality: the user reads the actual balance in their banking app, you declare it here. The tool compares it with the balance computed from declared movements and returns the gap. Zero gap: the books are right. Non-zero gap: movements are missing; the right answer is to declare them (declare_movements) and check again, and only as a last resort settle the gap in bulk with settle_check_gap. This is the safety net of declarative bookkeeping: offer it regularly.',
      inputSchema: z.object({
        account: z.string().describe('Name of the checked account'),
        balance: z.number().describe('Actual balance read in the banking app (may be negative)'),
        date: isoDate.optional().describe('Defaults to today'),
        note: freeNote.optional(),
      }),
    },
    async ({ account, balance, date, note }) =>
      run(async () => {
        const acc = await requireAccountByName(userId, account)
        const check = await recordBalanceCheck(context, {
          accountId: acc.id,
          declaredBalance: decimalText(balance),
          checkedOn: date,
          note,
        })
        const gap = Number(check.gap.amount)
        const guidance =
          gap === 0
            ? 'No gap: the declared movements match reality.'
            : gap < 0
              ? `${Math.abs(gap)} € of outflows are missing. Ask the user what was forgotten, declare it, then check again; otherwise settle in bulk with settle_check_gap (checkId below).`
              : `${gap} € of inflows are missing. Same approach: declare what is missing, or settle with settle_check_gap.`
        return ok({
          checkId: check.id,
          declared: Number(check.declaredBalance.amount),
          computed: Number(check.computedBalance.amount),
          gap,
          guidance,
        })
      }),
  )

  server.registerTool(
    'settle_check_gap',
    {
      description:
        'Settles a balance-check gap with an explicit adjustment movement, dated at the check, attributed to an actor of the user\'s choice (e.g. an "Unknown" actor) and categorizable. Last resort when the user cannot reconstruct the detail: always prefer declaring the real movements. The adjustment counts in the analysis like any other movement, because money really did move: set ghost: true only when the gap is a regularisation that says nothing about the flows, and leave it out when the gap stands for entries that were simply forgotten, whose amount belongs in the total for that period. Ask the user which of the two it is. Refuses a check without a gap.',
      inputSchema: z.object({
        checkId: z.string().describe('Balance check id, returned by record_balance_check'),
        actor: z.string().describe('Attribution actor (e.g. "Unknown"). Must already exist'),
        category: z.string().optional(),
        note: z.string().optional(),
        ghost: z
          .boolean()
          .optional()
          .describe(
            'true: the adjustment counts in the account balance but in no analysis. For a gap that explains nothing about the flows; never for forgotten entries',
          ),
      }),
    },
    async ({ checkId, actor, category, note, ghost }) =>
      run(async () => {
        const actorRow = (await requireActorByName(userId, actor)).actor
        const { movement } = await settleCheckGap(context, {
          checkId,
          actor: { id: actorRow.id },
          categoryId: category ? (await requireCategoryByName(userId, category)).id : undefined,
          note,
          ghost,
        })
        return ok({
          movementId: movement.id,
          kind: movement.kind,
          amount: Number(movement.amount.amount),
          ...(movement.ghost ? { ghost: true } : {}),
        })
      }),
  )

  server.registerTool(
    'manage_balance_checks',
    {
      description:
        'Reads and repairs the checks already recorded. Actions: list (per account or all, most recent first, with the gap and the adjustment that settled it), correct (the balance was misread, or read on another day), delete (the check should never have been recorded). Correcting is re-checking: the computed side is recalculated from the history as it stands now, for the date given, so the gap says what a check recorded today would say. The adjustment that settled the old gap follows on its own: realigned on the new gap, removed when nothing is left to settle. Deleting a check removes its adjustment too. Recording a fresh check is record_balance_check, settling a gap is settle_check_gap. When older checks remain, list ends with next: pass it back as after to read them.',
      inputSchema: z.object({
        action: z.enum(['list', 'correct', 'delete']),
        account: z.string().optional().describe('list: restrict to one account, by name'),
        check: z
          .string()
          .optional()
          .describe('correct/delete: id of the check, from list or record_balance_check'),
        balance: z
          .number()
          .optional()
          .describe('correct: the balance as it should have been read (may be negative)'),
        date: isoDate.optional().describe('correct: the day the balance was actually read'),
        note: freeNote.optional().describe('correct: free note, or "none" to clear it'),
        limit: z.number().int().min(1).max(200).optional().describe('list: default 50'),
        after: z
          .string()
          .optional()
          .describe('list: the next of the previous page, to read the older checks'),
      }),
    },
    async (a) =>
      run(async () => {
        if (a.action === 'list') {
          const accountId = a.account ? (await requireAccountByName(userId, a.account)).id : undefined
          const accounts = await accountsOf(context, {})
          const accountName = new Map(accounts.map((acc) => [acc.id, acc.name]))
          const { checks, next } = await balanceChecks(context, {
            accountId,
            limit: a.limit ?? 50,
            after: a.after,
          })
          const listed = ok(
            checks.map((c) => ({
              checkId: c.id,
              account: accountName.get(c.accountId),
              on: c.checkedOn,
              declared: Number(c.declaredBalance.amount),
              computed: Number(c.computedBalance.amount),
              gap: Number(c.gap.amount),
              settledByMovement: c.adjustmentId ?? undefined,
              note: c.note ?? undefined,
            })),
          )
          // Beside the list, which stays the plain array its readers know.
          return next ? { content: [...listed.content, ...ok({ next }).content] } : listed
        }
        if (!a.check) return fail(`${a.action} requires check: the id, from action list.`)
        if (a.action === 'delete') {
          await deleteBalanceCheck(context, { id: a.check })
          return ok({ checkId: a.check, deleted: true, note: 'Its adjustment, if any, went with it.' })
        }
        const { check, adjustment } = await correctBalanceCheck(context, {
          id: a.check,
          declaredBalance: a.balance === undefined ? undefined : decimalText(a.balance),
          checkedOn: a.date,
          note: clearable(a.note),
        })
        const ADJUSTMENT = {
          realigned: 'The adjustment settling this check was realigned on the new gap.',
          removed: 'Nothing was left to settle: the adjustment was removed.',
          none: 'No adjustment settles this check.',
        }
        return ok({
          checkId: check.id,
          on: check.checkedOn,
          declared: Number(check.declaredBalance.amount),
          computed: Number(check.computedBalance.amount),
          gap: Number(check.gap.amount),
          adjustment: ADJUSTMENT[adjustment],
        })
      }),
  )
}
