import { declareAsset } from '@abacus/investments'
import { upsertInstrument } from '@abacus/market'
import type { Executor } from '@abacus/platform'
import * as z from 'zod'
import { id, name } from '../fields.ts'
import { INSTRUMENT_KINDS, PRICE_SOURCES } from '../vocabulary.ts'

/** What is found on a market, as its source knows it. An exchange pair is quoted too, and is nothing one holds. */
export const quotedInstrument = z.object({
  kind: z.enum(INSTRUMENT_KINDS).exclude(['currency']),
  priceSource: z.enum(PRICE_SOURCES),
  /** What its source knows it by. */
  priceSourceRef: name,
  name,
  /** Any text: the market keeps it only when it has the form of an ISIN, and refuses nothing. */
  isin: z.string().max(10_000).nullable().optional(),
})

/**
 * What a gesture is about: an asset already declared, by id, or an instrument found on
 * a market. One the person already holds is that asset; any other is declared in the
 * transaction of the gesture: refused, it leaves none behind.
 */
export const assetRef = z.union([z.object({ id }), z.object({ name, instrument: quotedInstrument })])

/**
 * The id of that asset, declared on the way when it has to be. Whose an id is, or
 * whether there is one, is for the module that uses it to refuse.
 */
export async function assetIdOf(
  sql: Executor,
  userId: string,
  said: z.output<typeof assetRef>,
): Promise<string> {
  if ('id' in said) return said.id
  const instrument = await upsertInstrument(sql, said.instrument)
  return (await declareAsset(sql, userId, { name: said.name, instrument })).id
}
