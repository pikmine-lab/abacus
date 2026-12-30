import type { Entry } from '../entry.ts'
import { commitmentNames } from '../queries/commitment.names.ts'
import { commitments } from '../queries/commitments.ts'
import { financingSchedule } from '../queries/financing.schedule.ts'

export type { CommitmentNamed } from '../queries/commitment.names.ts'
export type { AccountGroup, CommitmentRead, PendingRead } from '../queries/commitments.ts'
export { commitmentNames, commitments, financingSchedule }

/**
 * The queries on the commitments. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const commitmentReadEntries: readonly Entry[] = [commitments, commitmentNames, financingSchedule]
