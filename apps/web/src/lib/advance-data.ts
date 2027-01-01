import {
  type Context,
  commitments as commitmentsOf,
  listActors,
  movements as movementsOf,
  type OpenClaim,
} from '@abacus/application'
import { getTranslations } from 'next-intl/server'
import type { LinkChoice } from '@/components/advance-links'
import { getFormat } from '@/lib/format-server'
import type { MovementRead } from '@/lib/movement-rows'

/**
 * What a link is written with, read once for a whole list: outside a page, each
 * reading of it asks again who is signed in and which language they chose.
 */
async function linkWords() {
  const [t, format] = await Promise.all([getTranslations('movements.links'), getFormat()])
  return { t, format }
}

/** What a claim was advanced on, in a few words: the expense and its day, or the financing. */
function advancedOn(
  on: { label: string } | { actorId: string | null; purchasedOn: string | null; happenedOn: string },
  actorName: Map<string, string>,
  { t, format }: Awaited<ReturnType<typeof linkWords>>,
): string {
  if ('label' in on) return t('onFinancing', { label: on.label })
  return t('onExpense', {
    label: actorName.get(on.actorId!) ?? '?',
    date: format.date(on.purchasedOn ?? on.happenedOn),
  })
}

/**
 * Names what each income in a list pays back ("Lea's share · Le Bistrot,
 * 10/05") or was received for ("Gym membership"), for the panel that corrects
 * it: the share and the commitment alone are ids. Keyed by that id.
 *
 * `expenses` and `commitments` hold at least those these incomes are tied to,
 * the ended ones included: the money was received for them all the same.
 */
export async function refundLabels(
  incomes: Pick<
    MovementRead,
    'sourceActorId' | 'refundsShareId' | 'refundsMovementId' | 'refundsCommitmentId' | 'reservesCommitmentId'
  >[],
  { expenses, commitments }: { expenses: MovementRead[]; commitments: { id: string; label: string }[] },
  actorName: Map<string, string>,
): Promise<Map<string, string>> {
  const words = await linkWords()
  const expenseOf = new Map(expenses.map((m) => [m.id, m]))
  const commitmentOf = new Map(commitments.map((c) => [c.id, c]))
  const labels = new Map<string, string>()
  for (const income of incomes) {
    const { refundsShareId, refundsMovementId, refundsCommitmentId, reservesCommitmentId } = income
    const reserved = commitmentOf.get(reservesCommitmentId ?? '')
    if (reserved) labels.set(reserved.id, reserved.label)
    const expense = expenseOf.get(refundsMovementId ?? '')
    const on = expense
      ? { ...expense, actorId: expense.targetActorId }
      : commitmentOf.get(refundsCommitmentId ?? '')
    // Read on the share of an expense: refunds older than the rule may come from someone else.
    // On the total of a financing, they always come from the person who owes it.
    const share = expense?.shares.find((s) => s.id === refundsShareId)
    const debtorId = share?.debtorActorId ?? income.sourceActorId
    if (refundsShareId && on)
      labels.set(
        refundsShareId,
        words.t('shareOf', {
          debtor: actorName.get(debtorId!) ?? '?',
          on: advancedOn(on, actorName, words),
        }),
      )
  }
  return labels
}

/**
 * Movements as a link offers them: who, how much, and when. An expense is
 * valued `movement:<id>`, apart from the claims it is listed with; an income
 * by its id alone.
 */
async function movementChoices(
  side: 'expense' | 'income',
  movements: MovementRead[],
  actorName: Map<string, string>,
): Promise<LinkChoice[]> {
  const { t, format } = await linkWords()
  return movements.map((m) => ({
    value: side === 'expense' ? `movement:${m.id}` : m.id,
    label: t('movementOption', {
      label: actorName.get((side === 'income' ? m.sourceActorId : m.targetActorId)!) ?? '?',
      amount: format.eur(m.amount.amount, 2),
      date: format.date(m.purchasedOn ?? m.happenedOn),
    }),
  }))
}

/** How many of the latest movements a link offers before anything is typed, and how many a search finds. */
const RECENT = 5
const FOUND = 20

/**
 * What a link between two movements can point at, the newest first: the
 * expenses an income may pay back, or the incomes an expense may be paid back
 * by. An income that already says what it is, by paying back a share, feeding
 * a reserve or settling an invoice, is not offered. Across the whole history:
 * the expense a refund pays back is often older than any window a screen opens
 * on.
 */
async function linkCandidates(
  context: Context,
  side: 'expense' | 'income',
  limit: number,
  search?: string,
): Promise<MovementRead[]> {
  const { movements } = await movementsOf(context, {
    kind: side,
    unlinked: side === 'income',
    search,
    limit,
  })
  return movements
}

/**
 * What an advance link offers when it opens, for the movement panel: the
 * claims awaited and the latest expenses an income may pay back, the running
 * subscriptions and financings it may have been received for, the latest
 * plain incomes an expense may be paid back by. The rest of the history is
 * searched (`searchLinkChoices`), never listed.
 */
export async function linkChoices(
  context: Context,
  claims: OpenClaim[],
  actorName: Map<string, string>,
): Promise<{
  claims: LinkChoice[]
  expenses: LinkChoice[]
  commitments: LinkChoice[]
  incomes: LinkChoice[]
}> {
  const words = await linkWords()
  const { t, format } = words
  const [expenses, incomes, commitments] = await Promise.all([
    linkCandidates(context, 'expense', RECENT),
    linkCandidates(context, 'income', RECENT),
    commitmentsOf(context, { sort: { field: 'next', direction: 'asc' } }).then((read) => read.commitments),
  ])
  return {
    claims: claims.map((c) => {
      const debtor = actorName.get(c.debtorActorId) ?? '?'
      const on = advancedOn(c.commitment ?? c.movement!, actorName, words)
      return {
        value: `claim:${c.id}`,
        label: t('claimOption', { debtor, remaining: format.eur(c.remaining.amount, 2), on }),
        // Searched by what the reader remembers of it, as a movement is.
        search: {
          texts: [debtor, on, c.movement?.note ?? ''],
          amounts: [
            Number(c.remaining.amount),
            Number(c.amount.amount),
            ...(c.movement ? [Number(c.movement.amount.amount)] : []),
          ],
        },
      }
    }),
    expenses: await movementChoices('expense', expenses, actorName),
    // Only those whose occurrences are expenses, the ones a reserve is drawn by.
    commitments: commitments
      .filter((c) => c.kind === 'financing' || (c.kind === 'subscription' && c.direction === 'outgoing'))
      .map((c) => ({
        value: `reserve:${c.id}`,
        label: t('commitmentOption', { label: c.label, kind: c.kind }),
        search: { texts: [c.label], amounts: [Number(c.amount.amount)] },
      })),
    incomes: await movementChoices('income', incomes, actorName),
  }
}

/**
 * The movements a link finds for what was typed, across the whole history,
 * valued as `linkChoices` values them on the same side.
 */
export async function searchLinkChoices(
  context: Context,
  side: 'expense' | 'income',
  search: string,
): Promise<LinkChoice[]> {
  const [found, { actors }] = await Promise.all([
    linkCandidates(context, side, FOUND, search),
    listActors(context, {}),
  ])
  return await movementChoices(side, found, new Map(actors.map((a) => [a.id, a.name])))
}
