import * as commitments from '@abacus/commitments'
import {
  catchUpLinks,
  linkOthers,
  type MovementLinks,
  mirrorRecovery,
  type OtherLinks,
  otherLinksOf,
  relinkOthers,
} from '@abacus/core/services/movementLinks'
import * as investments from '@abacus/investments'
import * as ledger from '@abacus/ledger'
import { type Executor, monthOf, Refusal } from '@abacus/platform'
import * as recoveries from '@abacus/recoveries'
import * as z from 'zod'
import { refusedWith } from '../entry.ts'
import { amount, day, id, name, note, shareAmount, signedAmount } from '../fields.ts'
import { stated } from '../stated.ts'
import { MOVEMENT_KINDS } from '../vocabulary.ts'

/*
 * What the gestures on a movement share: how they read what a person says of
 * one, how they tie it to the rest and release it, and how they give it back.
 */

/** The VAT inside the amount: what is no amount is not inside it either. */
export const vat = z
  .string()
  .refine(
    (value) => signedAmount.safeParse(value).success,
    refusedWith('vat_outside_amount', 'Not an amount, so not a part of one'),
  )
  .meta({ maxLength: signedAmount.maxLength ?? 0 })

/** A code of three letters: the module says which are, the source which it quotes. */
const currency = z
  .string()
  .refine((code) => code.length <= 3, refusedWith('bad_currency', 'Not a currency code: three letters'))
  .meta({ maxLength: 3 })

/**
 * Who the money comes from or goes to: someone known, by id, or a name. With
 * `create`, a name nobody answers to makes a new actor, in the transaction of
 * the gesture: refused, it leaves none behind.
 */
export const actorRef = z.union([z.object({ id }), z.object({ name, create: z.boolean() })])

/** The same, for who owes a share: no name at all has a refusal of its own. */
const debtorRef = z.union([
  z.object({ id }),
  z.object({
    name: z
      .string()
      .trim()
      .max(200)
      .refine(
        (said) => said !== '',
        refusedWith('advance_needs_actor', 'A share needs the actor who owes it'),
      )
      .refine((said) => name.safeParse(said).success, 'Not a name'),
    create: z.boolean(),
  }),
])

/** Who owes what of an expense, one line per person. */
export const shares = z.array(z.object({ debtor: debtorRef, amount: shareAmount })).max(100)

/** What a declaration and a correction both say of a movement, whoever its ends are. */
export const movementFields = {
  /** The day of the purchase with a card: a deferred one dates the movement on its debit. */
  happenedOn: day,
  amount,
  currency,
  /** With a foreign currency only: the euros the bank moved, instead of the rate of the day. */
  eurAmount: amount,
  note,
  /** Incomes already declared that pay this expense back. */
  refundedBy: z.array(id).max(100),
}

const money = z.object({ amount: z.string(), currency: z.string() })

export const movementOutput = z.object({
  id: z.string(),
  kind: z.enum(MOVEMENT_KINDS),
  /** The day the money moved: on a deferred card, the debit of its statement. */
  happenedOn: z.string(),
  /** Deferred card only: the day of the purchase. */
  purchasedOn: z.string().nullable(),
  /** Its statement has no debit day yet: it is in no balance. */
  awaitingDebit: z.boolean(),
  amount: money,
  /** What was paid abroad, `amount` being its counter-value. */
  original: money.nullable(),
  vat: money.nullable(),
  sourceAccountId: z.string().nullable(),
  sourceActorId: z.string().nullable(),
  targetAccountId: z.string().nullable(),
  targetActorId: z.string().nullable(),
  categoryId: z.string().nullable(),
  cardId: z.string().nullable(),
  note: z.string().nullable(),
  /** The month it is about, YYYY-MM, when that is not the month it settled in. */
  accrualMonth: z.string().nullable(),
  ghost: z.boolean(),
  activityId: z.string().nullable(),
  invoiceId: z.string().nullable(),
  commitmentId: z.string().nullable(),
  reservesCommitmentId: z.string().nullable(),
  refundsShareId: z.string().nullable(),
  balanceCheckId: z.string().nullable(),
})

/** A movement as the ledger keeps it, and what it is tied to. */
export function shown(
  { amount, currency, originalAmount, originalCurrency, accrualMonth, ...movement }: ledger.LedgerMovement,
  links: MovementLinks,
): z.input<typeof movementOutput> {
  return {
    ...movement,
    ...links,
    amount: { amount, currency },
    original:
      originalAmount === null || originalCurrency === null
        ? null
        : { amount: originalAmount, currency: originalCurrency },
    vat: links.vatAmount === null ? null : { amount: links.vatAmount, currency },
    accrualMonth: accrualMonth && monthOf(accrualMonth),
  }
}

/** A movement before a gesture changes it, which holds it first. Refuses with `movement_not_found`. */
export async function movementBefore(
  sql: Executor,
  userId: string,
  id: string,
): Promise<ledger.LedgerMovement> {
  const [movement] = await ledger.getMovements(sql, userId, [id])
  if (!movement) throw new Refusal('movement_not_found', `No movement ${id} for this user`)
  return movement
}

/** What a movement is tied to that pays nothing back and was received for no commitment. */
export const NO_RECOVERY: recoveries.IncomeLinks = { refundsShareId: null, reservesCommitmentId: null }

/** What is said of the links of a movement. On a correction, one left out is kept, and null takes it away. */
interface SaidLinks extends OtherLinks {
  reservesCommitmentId?: string | null | undefined
  /** The share an income pays back, or the expense whose share it is: the share wins over the expense. */
  refundsShareId?: string | null | undefined
  refundsMovementId?: string | null | undefined
}

function incomeSaid({
  refundsShareId,
  refundsMovementId,
  reservesCommitmentId,
}: SaidLinks): recoveries.IncomeSaid {
  if (refundsShareId) return stated({ refund: { shareId: refundsShareId }, reservesCommitmentId })
  if (refundsMovementId) return stated({ refund: { movementId: refundsMovementId }, reservesCommitmentId })
  const said = refundsShareId !== undefined || refundsMovementId !== undefined
  return stated({ refund: said ? null : undefined, reservesCommitmentId })
}

/**
 * Ties a movement the ledger has just written to what is said of it, and gives
 * its links as they now are. `before` is what it was, on a correction: what is
 * kept is then checked against what the movement became.
 *
 * What it pays back or was received for is checked first, then its invoice, its
 * activity and its VAT: of two faults, a person is always told the same one. The
 * shares it carries come after, by the gesture.
 *
 * The gesture holds the movement, and with it the expense it pays back, before
 * it reads anything: links read earlier would be written over those that another
 * gesture recorded meanwhile.
 */
export async function tie(
  sql: Executor,
  userId: string,
  movement: ledger.LedgerMovement,
  said: SaidLinks,
  before?: ledger.LedgerMovement,
): Promise<MovementLinks> {
  // An installment also reaches what is owed on the total of its financing.
  const paid = said.refundsMovementId
    ? await commitments.commitmentsPaidBy(sql, userId, [said.refundsMovementId])
    : new Map<string, string>()
  await catchUpLinks(sql, userId, {
    movementIds: [movement.id, said.refundsMovementId],
    commitmentIds: [...paid.values()],
    shareIds: [said.refundsShareId],
  })
  const invoiceId =
    said.invoiceId === undefined
      ? (await otherLinksOf(sql, userId, [movement.id])).get(movement.id)?.invoiceId
      : said.invoiceId
  const { links, changed } = await recoveries.tieIncome(sql, userId, movement, incomeSaid(said), {
    paysInvoice: Boolean(invoiceId),
    ...(before && { before }),
  })
  const others = await (before ? relinkOthers : linkOthers)(sql, userId, movement, said)
  if (changed) await mirrorRecovery(sql, movement.id, links)
  return { ...others, ...links }
}

/**
 * Makes each of these incomes, declared before and held by the gesture, the
 * refund of its sender's share of an expense. Nothing else of them changes, and
 * all their rules are checked again: one that breaks any is refused.
 */
export async function takeRefunds(
  sql: Executor,
  userId: string,
  expenseId: string,
  incomes: readonly string[] = [],
  rates: ledger.RateLookup,
): Promise<void> {
  for (const id of incomes) {
    const before = await movementBefore(sql, userId, id)
    const after = await ledger.correctMovement(sql, userId, id, {}, rates)
    await tie(sql, userId, after, { refundsMovementId: expenseId }, before)
  }
}

/**
 * Frees what is tied to a movement about to be deleted: its shares go with it,
 * the investment operation it paid for stands without it, and the commitment it
 * paid no longer counts it. The gesture holds that commitment, then the
 * movement. Refuses with `movement_not_found`, and with `refunded_movement`
 * while another movement pays one of its shares back.
 */
export async function releaseMovement(sql: Executor, userId: string, id: string): Promise<void> {
  await catchUpLinks(sql, userId, { movementIds: [id] })
  await recoveries.releaseMovement(sql, userId, id)
  await investments.releaseMovement(sql, userId, id)
  await commitments.releaseMovement(sql, userId, id)
}

/** An actor that a gesture had to create. */
export const createdActor = z.object({ id: z.string(), name: z.string() })

/** Gives the ids of the actors a gesture names, and keeps those it had to create on the way. */
export function actorsNamed(sql: Executor, userId: string) {
  const created: z.input<typeof createdActor>[] = []
  const idOf = async (ref: ledger.ActorRef) => {
    const { actor, created: isNew } = await ledger.resolveActor(sql, userId, ref)
    if (isNew) created.push({ id: actor.id, name: actor.name })
    return actor.id
  }
  const sharesOf = async (said: z.output<typeof shares>) => {
    const owed: recoveries.SharesSaid[] = []
    for (const { debtor, amount } of said) owed.push({ debtorActorId: await idOf(debtor), amount })
    return owed
  }
  return { created, idOf, sharesOf }
}
