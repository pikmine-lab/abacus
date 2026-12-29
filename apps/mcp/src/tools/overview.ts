import { type Context, preferences } from '@abacus/application'
import { listAccounts } from '@abacus/core/services/accounts'
import {
  type ActivityAlert,
  activityAlerts,
  isRuleAlert,
  isThresholdAlert,
} from '@abacus/core/services/activityAlerts'
import { latestCheck } from '@abacus/core/services/balanceChecks'
import { listCards } from '@abacus/core/services/cards'
import {
  listCommitmentsWithProgress,
  monthlyEquivalentEur,
  pendingOccurrences,
} from '@abacus/core/services/commitments'
import { holdingsValue } from '@abacus/core/services/investments'
import type { BreakdownRow } from '@abacus/core/services/reports'
import { flowMovements, spendingBreakdown, spendingByCategoryGroup } from '@abacus/core/services/reports'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { requireActivityByName, requireActorByName, requireCategoryByName } from '../resolve.ts'
import { advancesView } from './movements.ts'
import { clearable, isoDate, ok, run } from './shared.ts'

/** What an alert is worth: where a measure stands against its threshold, or how old a rule's source is. */
function alertFacts(alert: ActivityAlert) {
  if (isRuleAlert(alert))
    return {
      status: alert.status,
      reviewOn: alert.reviewOn ?? undefined,
      verifiedOn: alert.verifiedOn ?? undefined,
    }
  // A statement that will not compute: the reason names the rule to correct.
  if (!isThresholdAlert(alert)) return { reason: alert.reason }
  return {
    measure: alert.measure,
    over: alert.periodRef,
    // Written the way the threshold reads: the measure has to stay under the
    // value, or over it.
    rule: `${alert.measure} ${alert.comparison === 'lte' ? '<=' : '>='} ${alert.value}`,
    current: alert.current,
    consequence: alert.consequence,
  }
}

export function registerOverviewTools(server: McpServer, context: Context): void {
  const { userId } = context
  server.registerTool(
    'get_overview',
    {
      description:
        'The financial state, ready to reason about: balance per account with the freshness of its latest balance check and what that check still leaves unexplained (openGap: zero once an adjustment has settled the gap, so a non-zero one is always something to act on), commitment occurrences to confirm (past their date, or of the coming period and flagged ahead), the statements of deferred-debit cards whose debit is expected by now (cardStatementsToValidate: their purchases count in no balance until validated, so ask the user the day the bank debited each one, then manage_card_statements validate), outstanding advances (one claim per person and per thing advanced, with late when a debtor is behind the plan they gave: say it), and the committed monthly recurring cost. It also carries reading, which of the two readings of a month the user counts in, so every later analysis can be given in theirs and named. activityAlerts is what the regime of a business activity needs said today, and it is only ever a warning: this app never switches a regime on its own, because leaving a VAT exemption is adding the VAT rule (manage_levies) and changing regime is closing the activity and opening the next one (manage_activities). threshold_crossed: the measure went past the value the regime hinges on, and consequence says what that costs, in the user\'s own words: report it as written, never paraphrase it into a rule of your own. threshold_near: it is close enough to say so while there is still room to act. rule_review_due: the rule was computed against a text that was due to be checked again on reviewOn, and a yearly schedule ages every 1 January. rule_unconfirmed: no text ever fixed that value. Whenever you state a figure that a rule of one of the last two kinds produced (a provision, a reserve, what can be paid to oneself), say in the same breath that its source is unconfirmed or overdue, and name the rule: a figure is never quieter than its source. Start here when taking over without context, or to answer "where do I stand". Not for detailed history (list_movements) nor period analysis (analyze_flows), and not for the figures of an activity (get_activity_statement).',
      inputSchema: z.object({}),
    },
    async () =>
      run(async () => {
        const accounts = await listAccounts(userId)
        const names = new Map(accounts.map((a) => [a.id, a.name]))
        const accountsView = await Promise.all(
          accounts.map(async (a) => {
            const check = await latestCheck(userId, a.id)
            return {
              name: a.name,
              behavior: a.behavior,
              closed: a.closedOn !== null,
              balance: Number(a.balance),
              lastCheck: check ? { on: check.check.checkedOn, openGap: check.openGap } : 'never checked',
            }
          }),
        )
        const pending = await pendingOccurrences(userId, context.today)
        const advances = await advancesView(context)
        const statementsDue = (await listCards(userId)).flatMap((card) =>
          card.pending
            .filter((s) => s.dueOn <= context.today)
            .map((s) => ({
              card: card.name,
              cutOff: s.cutOffOn,
              expectedOn: s.dueOn,
              amount: Number(s.amount),
              purchases: s.purchases,
            })),
        )
        const commitments = (await listCommitmentsWithProgress(userId)).filter((c) => !c.cancelledOn)
        // In euros at the latest rate: a USD line added as-is would count
        // dollars as euros. A scheduled placement leaves the account like a
        // subscription does, but it is saving and not cost: added in here it
        // would answer "what do I spend" with money that is still the user's.
        const monthlyOut = commitments
          .filter((c) => c.direction === 'outgoing' && c.kind !== 'investment_plan')
          .reduce((sum, c) => sum + monthlyEquivalentEur(c), 0)
        const monthlyInvested = commitments
          .filter((c) => c.kind === 'investment_plan')
          .reduce((sum, c) => sum + monthlyEquivalentEur(c), 0)
        // An investment account's balance is its cash, so wealth is only whole
        // once the holdings are counted: what is worth stating is what those
        // add on top, at the last known price.
        const holdings = await holdingsValue(userId)
        const alerts = await activityAlerts(userId, context.today)
        return ok({
          // Balances have one reading; this one governs the flows, and it
          // rides along here because it is what every later total is in.
          reading: (await preferences(context, {})).reading,
          accounts: accountsView,
          holdings:
            holdings.value > 0
              ? {
                  value: Math.round(holdings.value * 100) / 100,
                  method: 'positions at their last known price, on top of the account balances above',
                  unpricedPositions: holdings.unpriced === 0 ? undefined : holdings.unpriced,
                }
              : undefined,
          pendingOccurrences: pending.map((p) => ({
            commitment: p.commitment.label,
            dueOn: p.dueOn,
            amount: p.amount,
            // Absent on a euro commitment; the euros are computed at
            // confirmation, at the occurrence day's rate.
            ...(p.commitment.currency !== 'EUR' ? { currency: p.commitment.currency } : {}),
            direction: p.commitment.direction,
            // The account of its own date, which is not always the one the
            // commitment hits today: a move may have happened in between.
            account: names.get(p.accountId),
            // Listed so a debit or a salary that lands before its month can be
            // recorded when it happens; said in words so it is not read as owed.
            ...(p.ahead
              ? {
                  ahead:
                    'not due yet, the coming period: confirm it only if the user says the money already moved, or names the day it will, and pass that date',
                }
              : {}),
            // A placement's occurrence also buys, so it cannot be confirmed
            // without the quantity: saying so here is what stops a confirm
            // attempt that would only come back refused.
            ...(p.placement
              ? {
                  invests: `into ${names.get(p.placement.targetAccountId)}`,
                  needs: 'quantity: the units the broker says the order bought',
                }
              : {}),
          })),
          // Absent when nothing waits: an empty list would read as a section to comment on.
          cardStatementsToValidate: statementsDue.length > 0 ? statementsDue : undefined,
          outstandingAdvances: advances,
          monthlyCommittedCost: Math.round(monthlyOut * 100) / 100,
          // Counted apart, never inside the cost above: what a scheduled
          // placement moves stays the user's money, in another form.
          monthlyScheduledInvestment:
            monthlyInvested > 0 ? Math.round(monthlyInvested * 100) / 100 : undefined,
          // Absent when a regime has nothing to say, which is the ordinary
          // case: an empty list would read as a section to comment on.
          activityAlerts:
            alerts.length === 0
              ? undefined
              : alerts.map((a) => ({
                  alert: a.kind,
                  activity: a.activityName,
                  about: a.subject,
                  source: a.sourceUrl ?? undefined,
                  ...alertFacts(a),
                })),
        })
      }),
  )

  server.registerTool(
    'analyze_flows',
    {
      description:
        'Breaks a period down by category, actor, activity, or the group its categories belong to, on either side of the ledger: spending by default, what came in with kind: income. Rows are ranked biggest first, the order the user sees on screen: keep it when reporting. An expense row carries two readings, gross (what actually left the accounts) and net (gross minus linked refunds actually received), and the ranking follows the net, because the net is what the period actually cost. An income row carries one amount: a refund is an advance coming back, not money earned, so refunds are left out of the income side rather than deducted from it. A business activity\'s income is net of what its regime makes it pay, the way a salary is net of its contributions: the payments of its rules (its expenses filed in a rule\'s settlement category) come off that activity\'s income, and grouped by actor, category or categoryGroup each of its incomes keeps its share of what remains. When those payments exceed what the activity received over the period asked, it made a loss: its income counts for nothing and what exceeds shows as expenses, under the category, actor and activity of those payments. Either way the net of the period is unchanged, and a loss belongs to the period read: charges paid the month after the receipts are a loss of that month alone, and none over both. Every row says how many movements make it. Internal transfers never appear here, and neither do movements declared as ghost: that is exactly what the flag is for, so a total that looks short of a known movement is not a bug. Group by categoryGroup to answer "where does the money go, by big mass" in a handful of rows instead of the full category list: each mass also carries the categories it merges, already totalled and ranked, so drilling into one costs no second call and no addition of your own. Rows with no group (or no category) come back as "(none)". activity, category and actor narrow the reading to one activity, one category or one actor ("none" for what carries none) without changing how any figure is computed, so a narrowed row is the very row the full reading shows: activity plus groupBy categoryGroup answers "where does this activity\'s money go", actor plus groupBy category "what was this actor paid for" (or, with kind: income, "what did it pay me for"). groupBy movement drills to the end: the movements behind a row, biggest net first, each counted exactly as the row counts it (refunds deducted, an activity\'s income for its share), so their nets add up to the row to the cent\'s rounding, which a list_movements amount does not; past limit, the rest comes back as one sum. Freelance revenue, net of its charges, is kind: income grouped by activity; get_activity_statement gives the revenue before them. A period can be read two ways (see reading): always tell the user which one the figures come from, because the same month has two legitimate totals.',
      inputSchema: z.object({
        from: isoDate,
        to: isoDate,
        groupBy: z.enum(['category', 'actor', 'activity', 'categoryGroup', 'movement']),
        activity: z
          .string()
          .optional()
          .describe('Activity name, or "none" for what belongs to no activity: only its movements are read'),
        category: z
          .string()
          .optional()
          .describe(
            'Category name, or "none" for the movements carrying no category: only its movements are read',
          ),
        actor: z
          .string()
          .optional()
          .describe(
            'Actor name or alias, or "none" for the movements with no actor: only the movements where it is the one paid (expense) or the one paying (income) are read',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe(
            'groupBy movement only: how many movements to list before the rest is summed. Default 20',
          ),
        kind: z
          .enum(['expense', 'income'])
          .optional()
          .describe(
            'Which side of the ledger to break down. expense (default): where the money went. income: where it came from. An internal transfer is neither, so it never shows in either',
          ),
        reading: z
          .enum(['cash', 'accrual'])
          .optional()
          .describe(
            'Absent: the reading the user counts in, the one their screens show (manage_preferences says which). cash: every movement counts on the day the money moved, which is what the bank statement says. accrual: a movement attached to another month counts in that month, which is what makes a month comparable to the next when a salary lands late or a rent is paid ahead. Pass one to answer "how was August really" (accrual) or "what left the accounts in August" (cash)',
          ),
      }),
    },
    async ({ from, to, groupBy, kind = 'expense', reading: asked, limit = 20, ...f }) =>
      run(async () => {
        // Absent, the figures come back in the reading the user counts in:
        // answering in the other one without being asked would put a table in
        // front of them that no screen of theirs shows.
        const reading = asked ?? (await preferences(context, {})).reading
        const activity = clearable(f.activity)
        const category = clearable(f.category)
        const actor = clearable(f.actor)
        const scope = {
          activityId: activity ? (await requireActivityByName(userId, activity)).id : activity,
          categoryId: category ? (await requireCategoryByName(userId, category)).id : category,
          actorId: actor ? (await requireActorByName(userId, actor)).actor.id : actor,
        }
        // An income has one figure where an expense has two: a refund never
        // enters the income side, so a gross and a net there would be the same
        // number written twice, and reading them as a pair would invent a
        // difference.
        const figures = (r: { gross: string; net: string }) =>
          kind === 'expense' ? { gross: Number(r.gross), net: Number(r.net) } : { amount: Number(r.gross) }
        const line = (r: BreakdownRow, dimension: string) => ({
          [dimension]: r.label ?? '(none)',
          ...figures(r),
          movements: Number(r.count),
        })
        // A group has no entity behind it, so it cannot be drilled into by a
        // filter: it comes with the categories it merges, the way the screen
        // unfolds it. Left to a second call, the totals would have to be added
        // up by whoever asked, which is exactly the arithmetic to avoid.
        let rest: { movements: number; gross?: number; net?: number; amount?: number } | undefined
        let rows: object[]
        if (groupBy === 'movement') {
          const leaves = await flowMovements(userId, from, to, kind, reading, scope, limit)
          rows = leaves.movements.map((m) => ({
            movementId: m.id,
            date: m.happenedOn,
            actor: m.actor ?? '(none)',
            ...figures(m),
            note: m.note ?? undefined,
          }))
          rest = leaves.rest ? { movements: Number(leaves.rest.count), ...figures(leaves.rest) } : undefined
        } else if (groupBy === 'categoryGroup')
          rows = (await spendingByCategoryGroup(userId, from, to, kind, reading, scope)).map((mass) => ({
            ...line(mass, 'categoryGroup'),
            categories: mass.categories.map((c) => line(c, 'category')),
          }))
        else
          rows = (await spendingBreakdown(userId, from, to, groupBy, kind, reading, scope)).map((r) =>
            line(r, groupBy),
          )
        // Both travel back with the figures: the side read is no longer in the
        // tool's name, and one month has two legitimate totals. A table saying
        // neither cannot be read out loud, and neither was necessarily asked
        // for here: one of them is the user's own reading.
        return ok({
          kind,
          reading,
          window:
            reading === 'accrual'
              ? `movements attached to ${from.slice(0, 7)} → ${to.slice(0, 7)} (whole months)`
              : `movements settled between ${from} and ${to}`,
          // Only what narrowed the reading, named as it was asked.
          ...(activity !== undefined ? { activity: activity ?? '(none)' } : {}),
          ...(category !== undefined ? { category: category ?? '(none)' } : {}),
          ...(actor !== undefined ? { actor: actor ?? '(none)' } : {}),
          rows,
          ...(rest ? { rest } : {}),
        })
      }),
  )
}
