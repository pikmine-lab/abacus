import { type CashLeg, linkCashEntries } from '@abacus/investments'
import * as ledger from '@abacus/ledger'
import type { Executor } from '@abacus/platform'

/**
 * Writes in the ledger the money that operations moved, in the transaction that recorded
 * or corrected them: one that has its entry keeps it, corrected, and any other gets one.
 */
export async function settleCash(sql: Executor, userId: string, legs: readonly CashLeg[]): Promise<void> {
  const links: { operationId: string; entryId: string }[] = []
  for (const { operationId, entryId, entry } of legs)
    if (entryId) await ledger.correctCashEntry(sql, userId, entryId, entry)
    else links.push({ operationId, entryId: await ledger.recordCashEntry(sql, userId, entry) })
  await linkCashEntries(sql, userId, links)
}
