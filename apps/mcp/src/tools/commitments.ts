import {
  accounts as accountsOf,
  type CommitmentRead,
  type Context,
  cancelCommitment,
  cards as cardsOf,
  categories as categoriesOf,
  changeCommitmentAccount,
  changeCommitmentPrice,
  commitments as commitmentsOf,
  confirmOccurrence,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  decimalText,
  editCommitment,
  financingSchedule,
  judgeSubscription,
  listActors,
  Refusal,
  reviseSchedule,
  skipOccurrence,
} from '@abacus/application'
import { COMMITMENT_SORTS, DEFAULT_COMMITMENT_SORT } from '@abacus/application/vocabulary'
import { resolveSort } from '@abacus/core/domain/sort'
import { listActivities } from '@abacus/core/services/catalog'
import { listAssets } from '@abacus/core/services/investments'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { GUIDANCE } from '../refusals.ts'
import {
  listsFor,
  requireAccountByName,
  requireActivityByName,
  requireActorByName,
  requireAssetByName,
  requireCardByName,
  requireCategoryByName,
  requireCommitment,
} from '../resolve.ts'
import { amountText, expectedRefunds, paidAbroad } from './movements.ts'
import { clearable, fail, freeNote, isoDate, lineError, ok, orderedBy, run, sortDirection } from './shared.ts'

/** Who owes what of a commitment: per occurrence, or, on a financing, on its total. */
const commitmentRefunds = z
  .array(
    z.object({
      from: z.string().describe('Name of the actor who owes this share'),
      amount: z
        .number()
        .positive()
        .describe(
          'What they owe back: of each occurrence, in the billing currency; or, with onTotal, of the whole financing, in euros',
        ),
      onTotal: z
        .boolean()
        .optional()
        .describe(
          "Financing only: they owe this much of the financing's total and pay it back on a rhythm of their own, instead of a share of every instalment",
        ),
    }),
  )
  .min(1)

/** The shares a declaration states: who owes one is created with the commitment, when nobody has that name. */
const declaredShares = (list: { from: string; amount: number }[]) =>
  list.map(({ from, amount }) => ({ debtor: { name: from, create: true }, amount: decimalText(amount) }))

const perOccurrence = ({ onTotal }: { onTotal?: boolean | undefined }) => !onTotal

export function registerCommitmentTools(server: McpServer, context: Context): void {
  const { userId } = context

  /** The shares a correction states: each debtor must already be known, and one who is not is refused with the names close to theirs. */
  async function knownShares(list: z.output<typeof commitmentRefunds>) {
    const shares = []
    for (const share of list)
      shares.push({
        debtor: { id: (await requireActorByName(userId, share.from)).actor.id },
        amount: decimalText(share.amount),
        perOccurrence: perOccurrence(share),
      })
    return shares
  }

  server.registerTool(
    'manage_subscription',
    {
      description:
        'Manages subscriptions and recurring incomes (open-ended commitments). Actions: create (new subscription, or a salary with direction incoming), change_price (the price changed: the dated history is kept, which is how raises become visible), set_judgment (essential / reducible / to_cancel, with a note), cancel (no more occurrences). A subscription partly paid back by others (an employer covering half a transport pass, flatmates sharing a box) states it once at create, with expectedRefunds, one share per person: every confirmed occurrence is then an advance on those shares, listed by list_outstanding_advances and refunded like any other. For an installment purchase use declare_financing. To correct what the commitment says about itself (label, actor, account, category, periodicity), use update_commitment: a mistyped label is a correction, not a price change. The actual debit of each occurrence is confirmed through confirm_due_movements, never through declare_movements.',
      inputSchema: z.object({
        action: z.enum(['create', 'change_price', 'set_judgment', 'cancel']),
        commitment: z
          .string()
          .optional()
          .describe('Every action except create: label (or id) of the commitment'),
        label: z.string().optional().describe('create: subscription name (e.g. "Netflix")'),
        actor: z.string().optional().describe('create: the actor debiting (or paying, if incoming)'),
        account: z.string().optional().describe('create: the debited (or credited) account'),
        amount: z
          .number()
          .positive()
          .optional()
          .describe('create: amount per period; change_price: the new amount'),
        currency: z
          .string()
          .length(3)
          .optional()
          .describe(
            "create/change_price: ISO 4217 code the commitment bills in, when not euros (a US SaaS in USD). Each confirmed occurrence converts at its own day's rate, like any movement. On change_price it moves with the new price (a service that starts billing in euros); past events keep their currency",
          ),
        periodUnit: z.enum(['week', 'month', 'year']).optional().describe('create: defaults to month'),
        periodCount: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('create: every N periods, defaults to 1'),
        firstDueOn: isoDate.optional().describe('create: next expected occurrence'),
        direction: z
          .enum(['outgoing', 'incoming'])
          .optional()
          .describe('create: incoming for a recurring income (salary), defaults to outgoing'),
        category: z.string().optional().describe('create: category of the generated movements'),
        activity: z
          .string()
          .optional()
          .describe('create: sphere of the generated movements (e.g. Freelance)'),
        judgment: z.enum(['essential', 'reducible', 'to_cancel']).optional().describe('create/set_judgment'),
        judgmentNote: freeNote.optional(),
        engagedUntil: isoDate.optional().describe('create: end of the contractual lock-in period, if any'),
        card: z
          .string()
          .optional()
          .describe(
            'create, outgoing only: the card it is billed to (manage_cards), which must debit the account. Each occurrence is then a purchase on it: on a deferred-debit card, it leaves the account on the debit day. Leave it out for a direct debit',
          ),
        expectedRefunds: expectedRefunds
          .optional()
          .describe(
            'create, outgoing only: who pays part of each occurrence back, one share per person, in the billing currency, adding up to at most amount. A share stated in percent is converted by you ("half of 80" is 40). Shares stay as stated when the price changes: a price below them is refused until they are lowered with update_commitment',
          ),
        effectiveOn: isoDate.optional().describe('change_price/cancel: effective date, defaults to today'),
      }),
    },
    async (a) =>
      run(async () => {
        if (a.action === 'create') {
          if (!a.label || !a.actor || !a.account || !a.amount || !a.firstDueOn)
            return fail('create requires label, actor, account, amount and firstDueOn.')
          const { commitment } = await createSubscription(context, {
            label: a.label,
            // Created with the subscription when nobody has that name: refused, it leaves nobody behind.
            actor: { name: a.actor, create: true },
            accountId: (await requireAccountByName(userId, a.account)).id,
            direction: a.direction,
            amount: decimalText(a.amount),
            currency: a.currency,
            periodUnit: a.periodUnit ?? 'month',
            periodCount: a.periodCount,
            firstDueOn: a.firstDueOn,
            categoryId: a.category ? (await requireCategoryByName(userId, a.category)).id : undefined,
            activityId: a.activity ? (await requireActivityByName(userId, a.activity)).id : undefined,
            judgment: a.judgment,
            judgmentNote: a.judgmentNote,
            engagedUntil: a.engagedUntil,
            cardId: a.card ? (await requireCardByName(userId, a.card)).id : undefined,
            refundShares: a.expectedRefunds && declaredShares(a.expectedRefunds),
          })
          return ok({ commitmentId: commitment.id, label: commitment.label, nextDueOn: commitment.nextDueOn })
        }
        if (!a.commitment) return fail(`${a.action} requires commitment (label or id).`)
        const target = await requireCommitment(userId, a.commitment)
        if (a.action === 'change_price') {
          if (!a.amount) return fail('change_price requires amount (the new price).')
          const { commitment } = await changeCommitmentPrice(context, {
            id: target.id,
            amount: decimalText(a.amount),
            currency: a.currency,
            effectiveOn: a.effectiveOn,
          })
          const { amount, currency } = commitment.amount
          return ok({
            commitmentId: commitment.id,
            amount: Number(amount),
            ...(currency !== 'EUR' ? { currency } : {}),
            note: 'Change recorded in the dated history.',
          })
        }
        if (a.action === 'set_judgment') {
          if (!a.judgment) return fail('set_judgment requires judgment.')
          const { commitment } = await judgeSubscription(context, {
            id: target.id,
            judgment: a.judgment,
            note: a.judgmentNote,
          })
          return ok({
            commitmentId: commitment.id,
            judgment: commitment.judgment,
            judgmentNote: commitment.judgmentNote,
          })
        }
        const { commitment: cancelled } = await cancelCommitment(context, {
          id: target.id,
          effectiveOn: a.effectiveOn,
        })
        return ok({ commitmentId: cancelled.id, cancelledOn: cancelled.cancelledOn })
      }),
  )

  server.registerTool(
    'update_commitment',
    {
      description:
        'Corrects what an existing commitment says about itself: its label, who bills it, how it is filed (category, activity), how often it falls, a subscription lock-in date, the card it is billed to and the share someone pays back on each occurrence, and for an investment plan the asset it buys and the account it feeds. Works on subscriptions, recurring incomes, financings and investment plans alike, and is the tool for "it is not called that", "wrong category". What it never touches: the movements already recorded, which state what happened on the account it happened on, so the correction applies from the next occurrence onwards. Three things have their own tool: the amount and the currency it is billed in, because a price change is dated history (manage_subscription change_price), the account, because a debit that moves does so on a date (change_commitment_account), and the schedule of a financing (manage_financing_schedule). Turning an outgoing commitment into an incoming one is not a correction: cancel it and declare the right one, because its own past movements would contradict a flipped direction.',
      inputSchema: z.object({
        commitment: z.string().describe('Label (or id) of the commitment to correct'),
        label: z.string().optional().describe('New label'),
        actor: z
          .string()
          .optional()
          .describe('The actor billing (or paying) from now on. Must already exist'),
        category: z.string().optional().describe('Exact name of an existing category, or "none" to clear it'),
        activity: z.string().optional().describe('Existing activity name, or "none" to clear it'),
        periodUnit: z.enum(['week', 'month', 'year']).optional(),
        periodCount: z.number().int().positive().optional().describe('Every N periods'),
        engagedUntil: z
          .string()
          .optional()
          .describe('Subscription only: end of the contractual lock-in as YYYY-MM-DD, or "none" to clear it'),
        asset: z
          .string()
          .optional()
          .describe(
            'Investment plan only: the asset its next occurrences buy. The occurrences already confirmed keep what they really bought',
          ),
        targetAccount: z
          .string()
          .optional()
          .describe('Investment plan only: the investment account it feeds from now on'),
        card: z
          .string()
          .optional()
          .describe(
            'Outgoing subscription or financing only: the card it is billed to from the next occurrence (manage_cards), which must debit its account, or "none" for a direct debit',
          ),
        expectedRefunds: z
          .union([commitmentRefunds, z.literal('none')])
          .optional()
          .describe(
            'Outgoing subscription or financing: who pays part of it back from now on, restated whole, or "none" to drop every share. On a subscription each share is part of every occurrence; on a financing too, unless onTotal says it is part of the whole. Every instalment covers what its shares take of it. Occurrences already confirmed keep the shares they were written with, and a claim on the total that already has refunds cannot be dropped this way (manage_claims remove)',
          ),
      }),
    },
    async (u) =>
      run(async () => {
        const target = await requireCommitment(userId, u.commitment)
        const category = clearable(u.category)
        const activity = clearable(u.activity)
        const card = clearable(u.card)
        const actor = u.actor ? { id: (await requireActorByName(userId, u.actor)).actor.id } : undefined
        const { commitment: updated } = await editCommitment(context, {
          id: target.id,
          label: u.label,
          actor,
          categoryId: category ? (await requireCategoryByName(userId, category)).id : category,
          activityId: activity ? (await requireActivityByName(userId, activity)).id : activity,
          periodUnit: u.periodUnit,
          periodCount: u.periodCount,
          engagedUntil: clearable(u.engagedUntil),
          assetId: u.asset ? (await requireAssetByName(userId, u.asset)).id : undefined,
          targetAccountId: u.targetAccount
            ? (await requireAccountByName(userId, u.targetAccount)).id
            : undefined,
          cardId: card ? (await requireCardByName(userId, card)).id : card,
          refundShares:
            u.expectedRefunds === undefined
              ? undefined
              : u.expectedRefunds === 'none'
                ? null
                : await knownShares(u.expectedRefunds),
        })
        return ok({
          commitmentId: updated.id,
          label: updated.label,
          every: `${updated.periodCount} ${updated.periodUnit}`,
          engagedUntil: updated.engagedUntil ?? undefined,
          note: 'Applies from the next occurrence: the movements already recorded are unchanged.',
        })
      }),
  )

  server.registerTool(
    'change_commitment_account',
    {
      description:
        'Moves a commitment to another account, from a date: "from next month that direct debit leaves the other account". The account a commitment hits is a dated history, like its amount, so this is an event and not a correction. Declare it the day it is learnt, future date included: every occurrence then lands on the account in force on its own date, including one confirmed weeks late, which is what keeps both balances true. Movements already recorded are never rewritten. For what a commitment says about itself with no date (label, actor, category, periodicity), use update_commitment.',
      inputSchema: z.object({
        commitment: z.string().describe('Label (or id) of the commitment'),
        account: z.string().describe('The account it hits from that date on'),
        effectiveOn: isoDate
          .optional()
          .describe('The date the move takes effect, past or future. Defaults to today'),
      }),
    },
    async (m) =>
      run(async () => {
        const target = await requireCommitment(userId, m.commitment)
        const account = await requireAccountByName(userId, m.account)
        const { commitment: updated } = await changeCommitmentAccount(context, {
          id: target.id,
          accountId: account.id,
          effectiveOn: m.effectiveOn,
        })
        const from = m.effectiveOn ?? 'today'
        return ok({
          commitmentId: updated.id,
          label: updated.label,
          account: account.name,
          effectiveOn: from,
          note: `Occurrences due before ${from} still land on the previous account, and movements already recorded are unchanged.`,
        })
      }),
  )

  server.registerTool(
    'declare_financing',
    {
      description:
        'Declares an installment purchase (financing): a total amount paid in N installments. Give the total and the number of installments and the schedule is written for you : equal amounts one period apart, the rounding cent on the last one. Pass installments instead when the real plan is not that: a prorated first month, uneven thirds, a date pushed off a weekend, a payment holiday. That is the normal case for a contract read off a paper, so prefer it whenever the user states actual dates or amounts. Whichever you pass, the installments must add up to the total. The remaining due is then the sum of what is still owed, and each installment is confirmed for its own amount through confirm_due_movements. A plan is not final once written: manage_financing_schedule revises it when reality moves (a date pushed back, an amount renegotiated, an installment added or dropped). A purchase financed for someone else says so with expectedRefunds: a share of every instalment, or with onTotal what they owe of the whole, paid back on their own rhythm (list_outstanding_advances then lists it as one claim; manage_claims records when they said they would pay).',
      inputSchema: z.object({
        label: z.string().describe('What is being financed (e.g. "Sofa x4")'),
        actor: z.string().describe('The creditor (store, payment provider)'),
        account: z.string().describe('Account debited at each installment'),
        totalAmount: z.number().positive().describe('Total owed across every installment'),
        installmentsTotal: z.number().int().min(2).describe('Total number of installments'),
        currency: z
          .string()
          .length(3)
          .optional()
          .describe(
            "ISO 4217 code the whole plan is written in (total and installments), when not euros. Fixed for the life of the plan; each confirmed installment converts at its own day's rate",
          ),
        firstDueOn: isoDate.describe('First installment date'),
        installments: z
          .array(
            z.object({
              dueOn: isoDate.describe('Date this installment is owed'),
              amount: z.number().positive().describe('Amount of this installment alone'),
            }),
          )
          .min(2)
          .optional()
          .describe(
            'The plan spelled out, in contractual order, one entry per installment. Use it as soon as the installments differ from each other or fall on irregular dates. Its length must equal installmentsTotal and its amounts must sum to totalAmount.',
          ),
        periodUnit: z
          .enum(['week', 'month', 'year'])
          .optional()
          .describe('Defaults to month; week with periodCount 2 for a pay-in-4 every two weeks'),
        periodCount: z.number().int().positive().optional(),
        category: z.string().optional(),
        card: z
          .string()
          .optional()
          .describe(
            'The card each installment is charged to (manage_cards), which must debit the account: the usual case for a pay-in-N. Each confirmed installment is then a purchase on it: on a deferred-debit card, it leaves the account on the statement debit day, while the schedule keeps its own date. Leave it out for a direct debit',
          ),
        expectedRefunds: commitmentRefunds
          .optional()
          .describe(
            'Who pays part of it back, one share per person. Without onTotal, a share of every instalment, at most it; with onTotal, a claim on the total, in euros (a plan in another currency is shared per instalment only). Every instalment covers what its shares take of it',
          ),
      }),
    },
    async (f) =>
      run(async () => {
        const { commitment } = await createFinancing(context, {
          label: f.label,
          actor: { name: f.actor, create: true },
          accountId: (await requireAccountByName(userId, f.account)).id,
          cardId: f.card ? (await requireCardByName(userId, f.card)).id : undefined,
          installments: f.installments?.map(({ dueOn, amount }) => ({ dueOn, amount: decimalText(amount) })),
          installmentsTotal: f.installmentsTotal,
          totalAmount: decimalText(f.totalAmount),
          currency: f.currency,
          periodUnit: f.periodUnit,
          periodCount: f.periodCount,
          firstDueOn: f.firstDueOn,
          categoryId: f.category ? (await requireCategoryByName(userId, f.category)).id : undefined,
          refundShares:
            f.expectedRefunds &&
            declaredShares(f.expectedRefunds).map((share, index) => ({
              ...share,
              perOccurrence: perOccurrence(f.expectedRefunds![index]!),
            })),
        })
        const { installments } = await financingSchedule(context, { id: commitment.id })
        return ok({
          commitmentId: commitment.id,
          label: commitment.label,
          totalAmount: Number(commitment.totalAmount!.amount),
          installmentsTotal: commitment.installmentsTotal,
          schedule: installments.map((i) => ({
            position: i.position,
            dueOn: i.dueOn,
            amount: Number(i.amount.amount),
          })),
        })
      }),
  )

  server.registerTool(
    'manage_financing_schedule',
    {
      description:
        "Reads and revises the written plan of a financing. show lists every installment with its id, its date, its amount and whether it is already paid. revise replaces that plan with the one you pass: this is how a pushed-back date, a renegotiated amount, an extra installment or an early settlement gets recorded, and the remaining due follows. Always show before revise, because a revision is the whole plan, not a patch: keep the id of every installment you keep, omit the id to add one, and leave a line out to drop it (dropping a paid one deletes the movement that paid it, so only do that when the installment never was owed). The total owed becomes the sum of the plan, so a renegotiation is expressible instead of blocked. Every amount is in the plan's own currency (shown by show; euros unless said otherwise). Fixing what was really debited on a paid installment can also be done through fix_movement: both sides stay in sync either way.",
      inputSchema: z.object({
        action: z.enum(['show', 'revise']),
        commitment: z.string().describe('Label (or id) of the financing'),
        installments: z
          .array(
            z.object({
              id: z
                .string()
                .optional()
                .describe('Id of the installment this line keeps, from show. Omit to add a new one'),
              dueOn: isoDate.describe('Date this installment is owed'),
              amount: z.number().positive().describe('Amount of this installment alone'),
            }),
          )
          .min(1)
          .optional()
          .describe('revise: the complete plan you want, in contractual order'),
      }),
    },
    async ({ action, commitment, installments }) =>
      run(async () => {
        const target = await requireCommitment(userId, commitment)
        if (target.kind !== 'financing')
          return fail(GUIDANCE.not_a_financing ?? 'Only a financing carries a written schedule.')
        if (action === 'revise' && !installments)
          return fail('revise requires installments: the whole plan you want, one entry per installment.')
        if (action === 'revise') {
          // An id copied wrong is answered like one that is gone, whatever it looks like.
          const { installments: current } = await financingSchedule(context, { id: target.id })
          const known = new Set(current.map((line) => line.id))
          if (installments!.some(({ id }) => id !== undefined && !known.has(id)))
            throw new Refusal('installment_not_found', 'No such installment in this financing')
        }
        const financing =
          action === 'revise'
            ? (
                await reviseSchedule(context, {
                  id: target.id,
                  installments: installments!.map((line) => ({ ...line, amount: decimalText(line.amount) })),
                })
              ).commitment
            : target
        const { amount: total, currency } = financing.totalAmount!
        const schedule = await financingSchedule(context, { id: financing.id })
        return ok({
          commitmentId: financing.id,
          label: financing.label,
          totalAmount: Number(total),
          // The whole plan is written in this currency: revise in it too.
          ...(currency !== 'EUR' ? { currency } : {}),
          nextDueOn: financing.nextDueOn,
          installments: schedule.installments.map((i) => ({
            id: i.id,
            position: i.position,
            dueOn: i.dueOn,
            amount: Number(i.amount.amount),
            status: i.movementId ? 'paid' : 'due',
          })),
        })
      }),
  )

  server.registerTool(
    'manage_investment_plan',
    {
      description:
        "Manages a scheduled placement: a fixed sum in euros that leaves one account for an investment account at a regular interval and buys an asset there (an automatic monthly payment into an ETF at a broker). Actions: create, change_amount (the instalment moved: the dated history is kept), cancel (no more occurrences). It is not a subscription and not an expense: an occurrence is an internal transfer, so it carries no actor and no category, and buying changes the form of the money rather than spending it. Both accounts are the user's own: the source is any account, often the broker's own cash account, and the target must be an investment account. The asset must already exist (manage_assets, which is also where an unknown fund is looked up). Each occurrence is confirmed through confirm_due_movements, which requires the quantity bought: nothing here can derive it. To correct what the plan says about itself (label, periodicity, the asset, the account it feeds) use update_commitment; to move the account the money leaves, change_commitment_account.",
      inputSchema: z.object({
        action: z.enum(['create', 'change_amount', 'cancel']),
        commitment: z.string().optional().describe('change_amount/cancel: label (or id) of the plan'),
        label: z.string().optional().describe('create: what the user calls it (e.g. "Versement MSCI World")'),
        account: z.string().optional().describe('create: the account the money leaves'),
        targetAccount: z
          .string()
          .optional()
          .describe('create: the investment account it feeds, where the purchase lands'),
        asset: z.string().optional().describe('create: the asset each occurrence buys. Must already exist'),
        amount: z
          .number()
          .positive()
          .optional()
          .describe(
            'create: what is paid in each period, in euros; change_amount: the new instalment. Euros only: an occurrence writes a purchase, and operations are not multi-currency',
          ),
        periodUnit: z.enum(['week', 'month', 'year']).optional().describe('create: defaults to month'),
        periodCount: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('create: every N periods, defaults to 1'),
        firstDueOn: isoDate.optional().describe('create: next expected occurrence'),
        activity: z.string().optional().describe('create: sphere of the generated transfers, if any'),
        effectiveOn: isoDate.optional().describe('change_amount/cancel: effective date, defaults to today'),
      }),
    },
    async (p) =>
      run(async () => {
        if (p.action === 'create') {
          if (!p.label || !p.account || !p.targetAccount || !p.asset || !p.amount || !p.firstDueOn)
            return fail('create requires label, account, targetAccount, asset, amount and firstDueOn.')
          const lists = listsFor(userId)
          const target = await requireAccountByName(userId, p.targetAccount, lists)
          const asset = await requireAssetByName(userId, p.asset)
          const { commitment: plan } = await createInvestmentPlan(context, {
            label: p.label,
            accountId: (await requireAccountByName(userId, p.account, lists)).id,
            targetAccountId: target.id,
            asset: { id: asset.id },
            amount: decimalText(p.amount),
            periodUnit: p.periodUnit ?? 'month',
            periodCount: p.periodCount,
            firstDueOn: p.firstDueOn,
            activityId: p.activity ? (await requireActivityByName(userId, p.activity)).id : undefined,
          })
          return ok({
            commitmentId: plan.id,
            label: plan.label,
            buys: asset.name,
            into: target.name,
            nextDueOn: plan.nextDueOn,
            note: 'Confirm each occurrence with confirm_due_movements, passing the quantity the broker shows.',
          })
        }
        if (!p.commitment) return fail(`${p.action} requires commitment (label or id).`)
        const plan = await requireCommitment(userId, p.commitment)
        if (p.action === 'change_amount') {
          if (!p.amount) return fail('change_amount requires amount (the new instalment).')
          const { commitment } = await changeCommitmentPrice(context, {
            id: plan.id,
            amount: decimalText(p.amount),
            effectiveOn: p.effectiveOn,
          })
          return ok({
            commitmentId: commitment.id,
            amount: Number(commitment.amount.amount),
            note: 'Change recorded in the dated history.',
          })
        }
        const { commitment: cancelled } = await cancelCommitment(context, {
          id: plan.id,
          effectiveOn: p.effectiveOn,
        })
        return ok({ commitmentId: cancelled.id, cancelledOn: cancelled.cancelledOn })
      }),
  )

  server.registerTool(
    'list_commitments',
    {
      description:
        'The commitments review: subscriptions with monthly-equivalent cost and judgment (essential / reducible / to_cancel), financings with paid installments and remaining due. This is the tool for "what could I cut?" and for tracking installment purchases. Includes ended ones (cancelled, or a financing paid off, which closes on its last installment) only with includeCancelled. Ranked by monthly-equivalent cost, biggest first: every money criterion ranks in euros, so a plan billed in another currency sits where its cost puts it and not where its face value would. The answer repeats the order it used. It also gives costByAccount, what each account has to cover a month in euros, split between each card that pays some of it and what the account pays by direct debit: the running subscriptions and financings only (a recurring income and a scheduled placement are no cost). Accounts and means come heaviest first, as on screen, and each means splits its subscriptions from its financings, each with its own monthly cost and its lines in the requested order or, without one, in the order the screen uses (subscriptions by monthly cost, financings by next due date). Quote those totals rather than adding the lines up. Every cost is what leaves the account: what others are expected to pay back (expectedRefunds: per occurrence in the billing currency, or onTotal of the total of a financing, in euros) is never taken off it, because a net only deducts money that has actually come back. Once a refund lands, analyze_flows reads that expense net of it. A financing claimed on its total says what came back: coveredByRefunds, deducted from the installments already paid, and refundedAhead, money received ahead of the installments it will cover, deducted from nothing yet: say it, the user holds that money for now but will spend it on the installments to come. A subscription or a financing someone gave money for (declare_movements forCommitment) carries its reserve: received, drawn by the occurrences confirmed so far (each reads net of it), and remaining, held for the coming ones and counted as income only once the commitment ends (releasedOn). Say what is left, and how many occurrences it still covers. Each line carries, when it has them: payee, the actor it pays (for a recurring income, the one paying it); category and activity, how its occurrences are filed; monthlyExpectedRefund, what others are expected to pay back of it a month, in euros at the latest rate, as a decimal string with its currency, said beside the cost and never taken off it.',
      inputSchema: z.object({
        includeCancelled: z.boolean().optional(),
        sortBy: z
          .enum(['monthly', 'amount', 'next', 'remaining', 'label'])
          .optional()
          .describe(
            'What the list is ordered on: monthly (default, the monthly equivalent in euros), amount (what is billed each time), next (the soonest occurrence first), remaining (financings only, what is still owed), label',
          ),
        direction: sortDirection,
      }),
    },
    async ({ includeCancelled, sortBy, direction }) =>
      run(async () => {
        const sort = resolveSort(COMMITMENT_SORTS, DEFAULT_COMMITMENT_SORT, sortBy, direction)
        // An order asked for ranks the lines of each account too; without one, they keep the screen's.
        const order = sortBy ? { subscriptions: sort, financings: sort } : undefined
        // Independent reads, run together.
        const [listed, accounts, assets, cards, { actors }, categories, activities] = await Promise.all([
          commitmentsOf(context, { activeOnly: !includeCancelled, sort, order }),
          accountsOf(context, {}),
          listAssets(userId),
          cardsOf(context, {}),
          listActors(context, {}),
          categoriesOf(context, {}),
          listActivities(userId),
        ])
        const names = new Map(accounts.map((a) => [a.id, a.name]))
        // A move already declared for a later date belongs in the review: it is
        // state nothing else would show before the day it takes effect.
        const account = (c: CommitmentRead) => ({
          account: names.get(c.accountId),
          movingTo: c.nextAccountMove
            ? { account: names.get(c.nextAccountMove.accountId), on: c.nextAccountMove.effectiveOn }
            : undefined,
        })
        const assetNames = new Map(assets.map((a) => [a.id, a.name]))
        const cardNames = new Map(cards.map((card) => [card.id, card.name]))
        const actorNames = new Map(actors.map((a) => [a.id, a.name]))
        const categoryNames = new Map(categories.map((c) => [c.id, c.name]))
        const activityNames = new Map(activities.map((a) => [a.id, a.name]))
        // Who it pays (or, for a recurring income, who pays it), how it is
        // filed, and what is expected back a month: each absent when it has none.
        const about = (c: CommitmentRead) => ({
          ...(c.actorId ? { payee: actorNames.get(c.actorId) } : {}),
          ...(c.categoryId ? { category: categoryNames.get(c.categoryId) } : {}),
          ...(c.activityId ? { activity: activityNames.get(c.activityId) } : {}),
          ...(c.monthlyExpectedBack ? { monthlyExpectedRefund: c.monthlyExpectedBack } : {}),
        })
        // Absent unless someone pays part of it back: who, how much, and whether
        // of every occurrence or of a financing's total.
        const owedBack = (c: CommitmentRead) =>
          c.shares.length === 0
            ? {}
            : {
                expectedRefunds: c.shares.map((share) => ({
                  from: actorNames.get(share.debtorActorId),
                  amount: Number(share.amount.amount),
                  ...(share.perOccurrence ? {} : { onTotal: true }),
                })),
              }
        // A claim on its total: what came back already covered of the paid
        // installments, and what came back ahead of the ones to come.
        const coverage = (c: CommitmentRead) => {
          const refunds = c.coverage?.refunds
          return refunds
            ? {
                coveredByRefunds: Number(refunds.covered.amount),
                refundedAhead: Number(refunds.ahead.amount),
              }
            : {}
        }
        // Absent unless an income was received for it: what came in, what its
        // occurrences drew, and what is left, held for the ones to come until
        // the commitment ends and it becomes an income (releasedOn).
        const reserve = (c: CommitmentRead) =>
          c.reserve
            ? {
                reserve: {
                  received: Number(c.reserve.received.amount),
                  drawn: Number(c.reserve.drawn.amount),
                  remaining: Number(c.reserve.remaining.amount),
                  ...(c.reserve.releasedOn ? { releasedOn: c.reserve.releasedOn } : {}),
                },
              }
            : {}
        // Nothing rather than a guess while no rate of its currency is known.
        const monthly = (c: CommitmentRead) => Number(c.monthlyEur?.amount ?? 0)
        const view = listed.commitments.map((c) => {
          if (c.kind === 'investment_plan') {
            return {
              type: 'investment_plan',
              label: c.label,
              id: c.id,
              ...account(c),
              ...about(c),
              amount: Number(c.amount.amount),
              every: `${c.periodCount} ${c.periodUnit}`,
              // Saving, not spending: the caller must not add this into a cost
              // total beside the subscriptions.
              monthlyInvested: monthly(c),
              buys: assetNames.get(c.assetId ?? ''),
              into: names.get(c.targetAccountId ?? ''),
              cancelledOn: c.cancelledOn ?? undefined,
              nextDueOn: c.nextDueOn,
            }
          }
          if (c.kind === 'financing' && c.progress) {
            return {
              type: 'financing',
              label: c.label,
              id: c.id,
              ...account(c),
              ...about(c),
              ...(c.cardId ? { card: cardNames.get(c.cardId) } : {}),
              // The plan's own currency: installment, remaining due and total
              // are all stated in it.
              ...(c.amount.currency !== 'EUR' ? { currency: c.amount.currency } : {}),
              installment: Number(c.amount.amount),
              paidInstallments: `${c.progress.paid}/${c.installmentsTotal}`,
              remainingDue: Number(c.progress.remainingDue.amount),
              ...owedBack(c),
              ...coverage(c),
              ...reserve(c),
              cancelledOn: c.cancelledOn ?? undefined,
              settledOn: c.settledOn ?? undefined,
              nextDueOn: c.settledOn ? undefined : c.nextDueOn,
            }
          }
          return {
            type: 'subscription',
            label: c.label,
            id: c.id,
            ...account(c),
            ...about(c),
            direction: c.direction,
            ...(c.cardId ? { card: cardNames.get(c.cardId) } : {}),
            amount: Number(c.amount.amount),
            ...(c.amount.currency !== 'EUR' ? { currency: c.amount.currency } : {}),
            every: `${c.periodCount} ${c.periodUnit}`,
            ...owedBack(c),
            ...reserve(c),
            // Always in euros (latest rate on a foreign commitment), so the
            // caller can add these up. What leaves the account, like the totals.
            monthlyEquivalent: monthly(c),
            judgment: c.judgment ?? 'not judged',
            judgmentNote: c.judgmentNote ?? undefined,
            engagedUntil: c.engagedUntil ?? undefined,
            cancelledOn: c.cancelledOn ?? undefined,
            nextDueOn: c.nextDueOn,
          }
        })
        // The groups of the screen, already totalled: an agent adding the lines
        // itself would convert nothing and could count a placement.
        const paying = listed.accounts.filter((group) => group.direction === 'outgoing')
        const costByAccount = paying.map((group) => ({
          account: names.get(group.accountId),
          monthlyCost: Number(group.monthly.amount),
          paidBy: group.means.map((means) => ({
            ...(means.cardId ? { card: cardNames.get(means.cardId) } : { directDebit: true }),
            monthlyCost: Number(means.monthly.amount),
            subscriptions: {
              monthlyCost: Number(means.subscriptions.monthly.amount),
              commitments: means.subscriptions.lines.map((c) => c.label),
            },
            financings: {
              monthlyCost: Number(means.financings.monthly.amount),
              commitments: means.financings.lines.map((c) => c.label),
            },
          })),
        }))
        return ok({ order: orderedBy(sort), commitments: view, costByAccount })
      }),
  )

  server.registerTool(
    'confirm_due_movements',
    {
      description:
        "Processes the commitment occurrences get_overview lists: those past their date, and the coming period's (flagged ahead), which is how a debit or a salary that lands before its month is recorded when it happens. confirm turns the oldest pending occurrence of the commitment into a real movement and advances the commitment by one period, so occurrences settle in order: list the same commitment twice to settle two, each with its own dueOn. Copy dueOn from get_overview: an occurrence already settled is then refused instead of the following one being settled in its place, and settledDueOn in the answer says which one a confirmation settled. Pass date when the money moved on another day than expected; dated in another month than the one it was due, the movement still counts in its due month, that attachment is automatic. skip advances without creating a movement (free month, paused service, a placement suspended for a month). When reality differed, pass the real amount : recording the truth always wins over the expectation, and that divergence is how silent price bumps get noticed. Then say which kind of divergence it was with amountIsTheNewNorm: a salary that moved for one month (short month, bonus) is a one-off, a raise or a price increase is permanent and must be recorded as such. If the user has not said which, ask before confirming. An investment plan is the one kind that cannot be confirmed on its own: it also writes the purchase, so it requires quantity, the units the broker says the order bought. Never compute that from a price: the order executed at an intraday price, and a quantity derived from a daily close would set a false average cost that drifts further with every occurrence. If the user has not given it, ask. Always prefer this tool over declare_movements for a subscription debit, and over record_investment_operations for a plan's purchase, otherwise the occurrence stays pending.",
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              commitment: z.string().describe('Label (or id) of the commitment'),
              action: z.enum(['confirm', 'skip']),
              // Checked by the gesture, on its own line: a wrong day here would refuse the whole batch.
              dueOn: z
                .string()
                .optional()
                .describe(
                  'The day the occurrence was due, as YYYY-MM-DD, copied from pendingOccurrences in get_overview. Pass it every time: it is what keeps a call sent twice from settling two occurrences. Omitted: the oldest one still pending, whichever it is',
                ),
              amount: z
                .number()
                .positive()
                .optional()
                .describe('confirm: the real amount when it differs from the expected one'),
              amountIsTheNewNorm: z
                .boolean()
                .optional()
                .describe(
                  'confirm + amount: true when that amount replaces the expected one from now on (a raise, a price increase). It updates the commitment and records a dated price change, so the history shows when it moved. Leave it out or false for a one-off month, which changes nothing for the next occurrences.',
                ),
              date: isoDate
                .optional()
                .describe(
                  'confirm: the real date when it differs from the due date, earlier included. The movement counts in the month the occurrence was due whatever this date is',
                ),
              eurAmount: z
                .number()
                .positive()
                .optional()
                .describe(
                  "confirm, foreign-currency commitment only: the euros the bank actually moved, when the statement shows them. Omitted: computed at the occurrence day's rate. The amount field stays in the commitment's own currency either way",
                ),
              quantity: z
                .number()
                .positive()
                .optional()
                .describe(
                  'confirm, investment plan only and required there: how many units the order bought, as the broker states them. Fractions are normal. Never derive it from a price',
                ),
              investedAmount: z
                .number()
                .positive()
                .optional()
                .describe(
                  'confirm, investment plan only: what was really invested, when the broker did not invest the whole instalment (it buys no fractions). The remainder then stays in the account cash, which is where it sits at the broker. Omitted: the whole instalment, order fees included, which is what makes the average cost match theirs',
                ),
            }),
          )
          .min(1),
      }),
    },
    async ({ items }) => {
      const results: unknown[] = []
      const names = new Map((await accountsOf(context, {})).map((a) => [a.id, a.name]))
      let lists = listsFor(userId)
      for (const item of items) {
        try {
          const { id, label, kind } = await requireCommitment(userId, item.commitment, lists)
          if (item.action === 'skip') {
            const { nextDueOn } = await skipOccurrence(context, { id, dueOn: item.dueOn })
            results.push({ commitment: label, skipped: true, nextDueOn })
          } else {
            const { movement, operation, settled, nextDueOn } = await confirmOccurrence(context, {
              id,
              dueOn: item.dueOn,
              amount: amountText(item.amount),
              happenedOn: item.date,
              usualFromNowOn: item.amountIsTheNewNorm,
              eurAmount: amountText(item.eurAmount),
              quantity: amountText(item.quantity),
              investedAmount: amountText(item.investedAmount),
            })
            // A financing paid off is no longer among those an unknown name is answered with.
            if (nextDueOn === null) lists = listsFor(userId)
            const { currency } = settled.expected
            const expected = Number(settled.expected.amount)
            results.push({
              commitment: label,
              settledDueOn: settled.dueOn,
              movementId: movement.id,
              amount: Number(movement.amount.amount),
              ...(movement.original ? { paid: paidAbroad(movement.original) } : {}),
              // A plan wrote a purchase too, and its cash remainder is the one
              // thing a reader cannot infer from the amounts above.
              ...(operation
                ? {
                    bought: Number(operation.quantity),
                    invested: Number(operation.amount.amount),
                    ...(settled.leftInCash ? { leftAsCash: Number(settled.leftInCash.amount) } : {}),
                  }
                : {}),
              // The account of the movement's own date: an occurrence confirmed
              // after the commitment moved lands on the one it really left.
              account: names.get(movement.sourceAccountId ?? movement.targetAccountId ?? ''),
              // Billed to a deferred card, it waits for its statement's debit.
              ...(movement.awaitingDebit
                ? { expectedDebitOn: movement.happenedOn, awaitingDebit: true }
                : {}),
              ...(settled.differs
                ? {
                    expected,
                    reference: settled.usualChanged
                      ? `Updated to ${item.amount} ${currency} and recorded as a dated price change.`
                      : kind === 'financing' && item.amountIsTheNewNorm
                        ? 'Unchanged: the amounts of a financing are those of its schedule, so amountIsTheNewNorm does nothing here. If the installments to come change too, revise them with manage_financing_schedule.'
                        : `Left at ${expected} ${currency}, treated as a one-off. Pass amountIsTheNewNorm if it is permanent.`,
                  }
                : {}),
            })
          }
        } catch (e) {
          // Refused for the occurrence it names: the one that comes next is what unblocks the call.
          const nextDueOn = e instanceof Refusal ? e.values.nextDueOn : undefined
          results.push({
            commitment: item.commitment,
            ok: false,
            error: lineError(e),
            ...(nextDueOn ? { nextDueOn } : {}),
          })
        }
      }
      return ok({ results })
    },
  )
}
