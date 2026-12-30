import type { Entry } from '../entry.ts'

/**
 * The entries on movements and balance checks. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const movementEntries: readonly Entry[] = []
