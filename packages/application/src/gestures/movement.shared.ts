import { linksOf, type MovementLinks } from '@abacus/core/services/movementLinks'
import * as ledger from '@abacus/ledger'
import { type Executor, monthOf, Refusal } from '@abacus/platform'
import * as z from 'zod'
import { refusedWith } from '../entry.ts'
import { amount, day, id, name, note, shareAmount, signedAmount } from '../fields.ts'
import { MOVEMENT_KINDS } from '../vocabulary.ts'

/*
 * What the gestures on a movement share: how they read what a person says of
 * one, and how they give it back.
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

/** A movement as the ledger keeps it, and what the old code ties to it. */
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

/** A movement with its links, before a gesture changes it. Refuses with `movement_not_found`. */
export async function movementBefore(sql: Executor, userId: string, id: string) {
  const [movement] = await ledger.getMovements(sql, userId, [id])
  const links = (await linksOf(sql, userId, [id])).get(id)
  if (!movement || !links) throw new Refusal('movement_not_found', `No movement ${id} for this user`)
  return { ...movement, ...links }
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
  /** The shares as packages/core takes them. */
  const sharesOf = async (said: z.output<typeof shares>) => {
    const owed: { debtorActorId: string; amount: number }[] = []
    for (const { debtor, amount } of said)
      owed.push({ debtorActorId: await idOf(debtor), amount: Number(amount) })
    return owed
  }
  return { created, idOf, sharesOf }
}
