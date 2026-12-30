import { catchUpCashEntries, logEvent } from '@abacus/application'

/**
 * What the server does once when it starts, and whether it is done, which
 * /api/health answers. A failure does not stop the server: it goes on serving,
 * and says it is not ready, so the deployment fails.
 */

/** How long to wait before each new attempt. */
const PAUSES_MS = [2_000, 10_000, 30_000]

/**
 * On globalThis: Next bundles instrumentation.ts and the routes apart, and each
 * would have a variable of its own.
 */
const state = globalThis as { abacusIsReady?: boolean }

export const isReady = (): boolean => state.abacusIsReady === true

/** Never rejects: nobody waits for it. */
export async function catchUp(
  work: () => Promise<unknown> = catchUpCashEntries,
  [pause, ...others]: readonly number[] = PAUSES_MS,
): Promise<void> {
  try {
    await work()
    state.abacusIsReady = true
  } catch (error) {
    const { code } = error as { code?: string }
    logEvent('cash_entries_not_caught_up', { ...(code && { code }) })
    if (pause !== undefined) setTimeout(() => void catchUp(work, others), pause)
  }
}
