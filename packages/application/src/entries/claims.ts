import type { Entry } from '../entry.ts'
import { openClaims } from '../queries/claims.open.ts'

export type { OpenClaim } from '../queries/claims.open.ts'
export { openClaims }

/**
 * The queries on what is still owed. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const claimEntries: readonly Entry[] = [openClaims]
