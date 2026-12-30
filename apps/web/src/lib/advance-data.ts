import { type Context, commitments as commitmentsOf, listActors } from '@abacus/application'
import type { Movement } from '@abacus/core/domain'
import { describeShares, linkCandidates, type OpenClaim, openClaims } from '@abacus/core/services/advances'
import { getTranslations } from 'next-intl/server'
import { cache } from 'react'
import type { LinkChoice } from '@/components/advance-links'
import { getFormat } from '@/lib/format-server'

/**
 * Every commitment of the person, the ended ones included, the next to fall
 * first. A page names those its lines were received for and offers those that
 * run: read once for both, React keeping it for the time of a render only.
 */
const everyCommitment = cache(async (context: Context) => {
  const sort = { field: 'next', direction: 'asc' } as const
  return (await commitmentsOf(context, { activeOnly: false, sort })).commitments
})

/** What a claim was advanced on, in a few words: the expense and its day, or the financing. */
async function advancedOn(
  claim: Pick<OpenClaim, 'movement' | 'commitment'>,
  actorName: Map<string, string>,
): Promise<string> {
  const t = await getTranslations('movements.links')
  const format = await getFormat()
  if (claim.commitment) return t('onFinancing', { label: claim.commitment.label })
  const m = claim.movement!
  return t('onExpense', {
    label: actorName.get(m.targetActorId!) ?? '?',
    date: format.date(m.purchasedOn ?? m.happenedOn),
  })
}

/**
 * Names what each income in a list pays back ("Lea's share · Le Bistrot,
 * 10/05") or was received for ("Gym membership"), for the panel that corrects
 * it: the share and the commitment alone are ids. Keyed by that id.
 */
export async function refundLabels(
  context: Context,
  movements: Pick<Movement, 'refundsShareId' | 'reservesCommitmentId'>[],
  actorName: Map<string, string>,
): Promise<Map<string, string>> {
  const t = await getTranslations('movements.links')
  const described = await describeShares(
    context.userId,
    movements.flatMap((m) => (m.refundsShareId ? [m.refundsShareId] : [])),
  )
  const labels = new Map<string, string>()
  const reserved = new Set(movements.flatMap((m) => (m.reservesCommitmentId ? [m.reservesCommitmentId] : [])))
  // Ended ones included: the money was received for it all the same.
  if (reserved.size > 0)
    for (const c of await everyCommitment(context)) if (reserved.has(c.id)) labels.set(c.id, c.label)
  for (const [id, d] of described)
    labels.set(
      id,
      t('shareOf', {
        debtor: actorName.get(d.share.debtorActorId) ?? '?',
        on: await advancedOn(d, actorName),
      }),
    )
  return labels
}

/**
 * Movements as a link offers them: who, how much, and when. An expense is
 * valued `movement:<id>`, apart from the claims it is listed with; an income
 * by its id alone.
 */
async function movementChoices(
  side: 'expense' | 'income',
  movements: Movement[],
  actorName: Map<string, string>,
): Promise<LinkChoice[]> {
  const t = await getTranslations('movements.links')
  const format = await getFormat()
  return movements.map((m) => ({
    value: side === 'expense' ? `movement:${m.id}` : m.id,
    label: t('movementOption', {
      label: actorName.get((side === 'income' ? m.sourceActorId : m.targetActorId)!) ?? '?',
      amount: format.eur(Number(m.amount), 2),
      date: format.date(m.purchasedOn ?? m.happenedOn),
    }),
  }))
}

/** How many of the latest movements a link offers before anything is typed. */
const RECENT = 5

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
  const t = await getTranslations('movements.links')
  const format = await getFormat()
  const [expenses, incomes, commitments] = await Promise.all([
    linkCandidates(context.userId, 'expense', undefined, RECENT),
    linkCandidates(context.userId, 'income', undefined, RECENT),
    everyCommitment(context),
  ])
  return {
    claims: await Promise.all(
      claims.map(async (c) => {
        const debtor = actorName.get(c.share.debtorActorId) ?? '?'
        const on = await advancedOn(c, actorName)
        return {
          value: `claim:${c.share.id}`,
          label: t('claimOption', { debtor, remaining: format.eur(c.remaining, 2), on }),
          // Searched by what the reader remembers of it, as a movement is.
          search: {
            texts: [debtor, on, c.movement?.note ?? ''],
            amounts: [
              c.remaining,
              Number(c.share.amount),
              ...(c.movement ? [Number(c.movement.amount)] : []),
            ],
          },
        }
      }),
    ),
    expenses: await movementChoices('expense', expenses, actorName),
    // Only those whose occurrences are expenses, the ones a reserve is drawn by.
    commitments: commitments
      .filter((c) => !c.cancelledOn && !c.settledOn)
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
    linkCandidates(context.userId, side, search),
    listActors(context, {}),
  ])
  return await movementChoices(side, found, new Map(actors.map((a) => [a.id, a.name])))
}

export { openClaims }
