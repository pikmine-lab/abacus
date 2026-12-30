import type { Executor } from '../db/client.ts'
import { getActivity } from '../db/datasources/catalog.ts'
import {
  type CommitmentLinks,
  commitmentLinks,
  writeCommitmentLinks,
} from '../db/datasources/commitmentLinks.ts'
import { getAsset } from '../db/datasources/investments.ts'
import { DomainError } from '../domain/errors.ts'

/**
 * What a commitment carries that its module knows nothing of: the activity its
 * occurrences belong to, and the asset an investment plan buys. The columns sit
 * on its row until activities and investments have a module of their own; the
 * module of the commitments neither reads nor writes them.
 *
 * Each function takes part in the transaction of the gesture, next to the call
 * that declares or corrects the commitment.
 */
export type { CommitmentLinks }

/**
 * Ties to a commitment what the person says of it: absent keeps a link as it
 * is, null takes the activity away. Refuses with `activity_not_found` and
 * `asset_not_found`, in the same words for someone else's.
 *
 * A closed activity is taken: a commitment may outlive it, and it is each of
 * its occurrences that is refused once later than the closing (linkMovement).
 * That only a plan buys an asset is for the caller to refuse.
 */
export async function linkCommitment(
  tx: Executor,
  userId: string,
  commitmentId: string,
  { activityId, assetId }: { activityId?: string | null | undefined; assetId?: string | undefined },
): Promise<void> {
  if (activityId && !(await getActivity(tx, userId, activityId)))
    throw new DomainError('activity_not_found', `No activity ${activityId} for this user`)
  if (assetId !== undefined && !(await getAsset(tx, userId, assetId)))
    throw new DomainError('asset_not_found', `No asset ${assetId} for this user`)
  if (activityId === undefined && assetId === undefined) return
  if (!(await writeCommitmentLinks(tx, userId, commitmentId, { activityId, assetId })))
    throw new DomainError('commitment_not_found', `No commitment ${commitmentId} for this user`)
}

/** The links of these commitments, or of all of them, by commitment; none for one that is missing or someone else's. */
export async function commitmentLinksOf(
  sql: Executor,
  userId: string,
  ids?: readonly string[],
): Promise<Map<string, CommitmentLinks>> {
  const rows = await commitmentLinks(sql, userId, ids)
  return new Map(rows.map(({ id, ...links }) => [id, links]))
}
