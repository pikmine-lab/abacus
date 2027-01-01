import * as investments from '@abacus/investments'
import type { Executor } from '@abacus/platform'
import * as z from 'zod'
import { amountOutput, dayOutput } from '../account-output.ts'
import { defineEntry } from '../entry.ts'
import { day, id, note } from '../fields.ts'
import { stated } from '../stated.ts'
import { OPERATION_TYPES } from '../vocabulary.ts'
import { assetIdOf, assetRef } from './asset.shared.ts'
import { settleCash } from './operation.shared.ts'

/** How many operations one declaration holds: several years of a portfolio, typed in at once. */
const MAX_OPERATIONS = 500

/**
 * A quantity, an amount or a price, in plain decimals. Its value is for the module to
 * judge, in its turn: of two faults, a person is always told the same one.
 */
export const decimal = z.string().max(400)

/** What the gestures on an operation answer with, for each. */
export const operationOutput = z.object({
  id: z.string(),
  accountId: z.string(),
  /** Null on a fee of the account, which is about no asset. */
  assetId: z.string().nullable(),
  type: z.enum(OPERATION_TYPES),
  /** On a purchase or a sale only, with eight decimals. */
  quantity: z.string().nullable(),
  /** What left or entered the account, always above zero: the type says which way. */
  amount: amountOutput,
  operatedOn: dayOutput,
  note: z.string().nullable(),
  /** The transfer that paid for it, when a scheduled placement recorded both. */
  movementId: z.string().nullable(),
})

export const shownOperation = ({
  amount,
  currency,
  ...rest
}: investments.Operation): z.input<typeof operationOutput> => ({ ...rest, amount: { amount, currency } })

const operationInput = z.object({
  accountId: id,
  /** Left out on a fee of the account alone. */
  asset: assetRef.optional(),
  type: z.enum(OPERATION_TYPES),
  /** On a purchase or a sale only. */
  quantity: decimal.optional(),
  /** What really left or entered the account, fees included, in euros. */
  amount: decimal.optional(),
  /** Instead of the amount, which is then this times the quantity. */
  unitPrice: decimal.optional(),
  operatedOn: day,
  note: note.optional(),
})

type Found = Extract<z.output<typeof assetRef>, { instrument: unknown }>

const keyOf = ({ instrument: { priceSource, priceSourceRef } }: Found) => `${priceSource} ${priceSourceRef}`

/**
 * The id of the asset each line is about. Those found on a market are declared once
 * each, in the order of their references, whatever the order of the lines: an instrument
 * is shared, and stays held until the gesture is done. Two declarations that name the
 * same ones would otherwise each wait for the other.
 */
async function assetIdsOf(
  sql: Executor,
  userId: string,
  lines: readonly { asset?: z.output<typeof assetRef> | undefined }[],
): Promise<(string | undefined)[]> {
  const found = new Map<string, Found>()
  for (const { asset } of lines)
    if (asset && 'instrument' in asset && !found.has(keyOf(asset))) found.set(keyOf(asset), asset)
  const ids = new Map<string, string>()
  for (const [key, asset] of [...found].sort(([a], [b]) => (a < b ? -1 : 1)))
    ids.set(key, await assetIdOf(sql, userId, asset))
  return lines.map(({ asset }) => asset && ('id' in asset ? asset.id : ids.get(keyOf(asset))))
}

/**
 * Records what happened inside investment accounts, and the money each operation moved.
 * All of it is one declaration: a line refused leaves nothing of the others, nor the
 * assets they would have declared on the way.
 */
export const recordOperations = defineEntry({
  name: 'operation.record',
  kind: 'gesture',
  access: 'owner',
  input: z.object({ operations: z.array(operationInput).max(MAX_OPERATIONS) }),
  output: z.object({ operations: z.array(operationOutput) }),
  async run({ sql, context: { userId } }, { operations: lines }) {
    const assetIds = await assetIdsOf(sql, userId, lines)
    const said = lines.map(({ asset: _, ...line }, i) => stated({ ...line, assetId: assetIds[i] }))
    const { operations, cash } = await investments.recordOperations(sql, userId, said)
    await settleCash(sql, userId, cash)
    return { operations: operations.map(shownOperation) }
  },
})
