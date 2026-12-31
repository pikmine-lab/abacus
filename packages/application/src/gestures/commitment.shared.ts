import type { Commitment } from '@abacus/commitments'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { refusedWith } from '../entry.ts'
import {
  COMMITMENT_KINDS,
  DIRECTIONS,
  JUDGMENTS,
  MAX_LABEL_LENGTH,
  MAX_PERIODS,
  PERIOD_UNITS,
  type PeriodUnit,
} from '../vocabulary.ts'
import { type actorsNamed, createdActor, movementFields, shares } from './movement.shared.ts'

/*
 * What the gestures on a commitment share: how they read what a person says of
 * one, and how they give it back.
 */

export const { currency } = movementFields

/** What a commitment is called, without the spaces around it, in the characters a person counts: an emoji is one. */
export const label = z
  .string()
  .trim()
  .refine(
    (said) => said !== '' && !said.includes('\0') && [...said].length <= MAX_LABEL_LENGTH,
    refusedWith('bad_label', `A name holds 1 to ${MAX_LABEL_LENGTH} characters`),
  )
  .meta({ maxLength: MAX_LABEL_LENGTH })

export const periodUnit = z
  .custom<PeriodUnit>(
    (said) => PERIOD_UNITS.some((unit) => unit === said),
    refusedWith('bad_period', 'Not a week, a month or a year'),
  )
  .meta({ enum: [...PERIOD_UNITS] })

export const periodCount = z
  .number()
  .refine(
    (said) => Number.isInteger(said) && said >= 1 && said <= MAX_PERIODS,
    refusedWith('bad_period', `Not a whole number of periods, from 1 to ${MAX_PERIODS}`),
  )
  .meta({ minimum: 1, maximum: MAX_PERIODS })

const LONGEST_CORRECTED = 100_000
const LARGEST_COUNT = 2 ** 31 - 1

/**
 * The name and the period in a correction, as wide as what may be recorded: one
 * from before they had bounds comes back as it is with what is corrected beside
 * it, and the module refuses only the one that changes.
 */
export const corrected = {
  label: z
    .string()
    .trim()
    .refine(
      (said) => !said.includes('\0') && said.length <= LONGEST_CORRECTED,
      refusedWith('bad_label', `A name holds 1 to ${MAX_LABEL_LENGTH} characters`),
    )
    .meta({ maxLength: LONGEST_CORRECTED }),
  periodCount: z
    .number()
    .refine(
      (said) => Math.abs(said) <= LARGEST_COUNT,
      refusedWith('bad_period', `Not a whole number of periods, from 1 to ${MAX_PERIODS}`),
    )
    .meta({ minimum: -LARGEST_COUNT, maximum: LARGEST_COUNT }),
}

/** Who owes what of a commitment, one line per person: of each occurrence, or of the total of a financing. */
export const commitmentShares = z.array(shares.element.extend({ perOccurrence: z.boolean() })).max(100)

/** The shares as the module of the recoveries takes them, their debtors created on the way when they may be. */
export async function sharesOf(
  actors: ReturnType<typeof actorsNamed>,
  said: z.output<typeof commitmentShares>,
) {
  const owed = await actors.sharesOf(said)
  return owed.map((share, index) => ({ ...share, perOccurrence: said[index]!.perOccurrence }))
}

export const commitmentOutput = z.object({
  id: z.string(),
  kind: z.enum(COMMITMENT_KINDS),
  direction: z.enum(DIRECTIONS),
  label: z.string(),
  /** Who is paid, or who pays. None on an investment plan. */
  actorId: z.string().nullable(),
  /** The account it hits today. */
  accountId: z.string(),
  /** Investment plan only: the account it feeds. */
  targetAccountId: z.string().nullable(),
  categoryId: z.string().nullable(),
  cardId: z.string().nullable(),
  /** What one occurrence costs. On a financing, the next installment. */
  amount: amountOutput,
  periodUnit: z.enum(PERIOD_UNITS),
  periodCount: z.int(),
  nextDueOn: dayOutput,
  judgment: z.enum(JUDGMENTS).nullable(),
  judgmentNote: z.string().nullable(),
  /** The day until which it cannot be cancelled. */
  engagedUntil: dayOutput.nullable(),
  /** Financing only: how many installments it has, and what they add up to. */
  installmentsTotal: z.int().nullable(),
  totalAmount: amountOutput.nullable(),
  cancelledOn: dayOutput.nullable(),
  /** Financing only: the day its last installment was paid, once none is due. */
  settledOn: dayOutput.nullable(),
  /** The next change of account already announced. */
  nextAccountMove: z.object({ accountId: z.string(), effectiveOn: dayOutput }).nullable(),
})

/** What a gesture that changes a commitment gives back. */
export const commitmentAnswer = z.object({ commitment: commitmentOutput })

/** The same, with the actors it had to create: who is paid, and who owes a share. */
export const commitmentWithActors = commitmentAnswer.extend({ createdActors: z.array(createdActor) })

export function shownCommitment({
  amount,
  currency,
  totalAmount,
  ...commitment
}: Commitment): z.input<typeof commitmentOutput> {
  return {
    ...commitment,
    amount: { amount, currency },
    totalAmount: totalAmount === null ? null : { amount: totalAmount, currency },
  }
}
