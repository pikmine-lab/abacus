import { assetsOf } from '@abacus/investments'
import type { Executor } from '../db/client.ts'
import { getActivity } from '../db/datasources/catalog.ts'
import {
  type CommitmentLinks,
  commitmentLinks,
  type PlanLink,
  planLinks as planLinksDs,
  writeCommitmentLinks,
} from '../db/datasources/commitmentLinks.ts'
import { DomainError } from '../domain/errors.ts'

/**
 * What a commitment carries that its module knows nothing of: the activity its
 * occurrences belong to, whose column sits on its row until activities have a
 * module of their own, and the asset a scheduled placement buys. The module of the
 * commitments neither reads nor writes either.
 *
 * What a placement buys belongs to the module of the investments. The column of the
 * commitment still says it, for the image that served before that module: mirrorPlan
 * writes it in the same transaction, and planLinks gives what that image wrote there.
 *
 * Each function takes part in the transaction of the gesture, next to the call
 * that declares or corrects the commitment.
 */
export type { CommitmentLinks, PlanLink }

/**
 * Ties to a commitment the activity the person says: absent keeps it as it is,
 * null takes it away. Refuses with `activity_not_found`, in the same words for
 * someone else's.
 *
 * A closed activity is taken: a commitment may outlive it, and it is each of
 * its occurrences that is refused once later than the closing (linkOthers).
 */
export async function linkCommitment(
  tx: Executor,
  userId: string,
  commitmentId: string,
  { activityId }: { activityId?: string | null | undefined },
): Promise<void> {
  if (activityId && !(await getActivity(tx, userId, activityId)))
    throw new DomainError('activity_not_found', `No activity ${activityId} for this user`)
  if (activityId === undefined) return
  if (!(await writeCommitmentLinks(tx, userId, commitmentId, { activityId })))
    throw unknownCommitment(commitmentId)
}

/**
 * Writes on a commitment the asset it buys, for an image that knows nothing else.
 * A gesture that says nothing of the asset does not call it. Refuses with
 * `asset_not_found`, in the same words for someone else's. That only a placement
 * buys an asset is for the caller to refuse.
 *
 * It goes away with the column, in the last step of issue #192.
 */
export async function mirrorPlan(
  tx: Executor,
  userId: string,
  commitmentId: string,
  assetId: string,
): Promise<void> {
  const [asset] = await assetsOf(tx, userId, [assetId])
  if (!asset) throw new DomainError('asset_not_found', `No asset ${assetId} for this user`)
  if (!(await writeCommitmentLinks(tx, userId, commitmentId, { assetId })))
    throw unknownCommitment(commitmentId)
}

const unknownCommitment = (id: string) =>
  new DomainError('commitment_not_found', `No commitment ${id} for this user`)

/**
 * What the column says each placement buys, stopped ones included, by ascending
 * commitment: those of a person, those of these commitments, or all of them. For
 * `alignPlans` of the investments, which brings its table in line.
 *
 * The commitments are held until the transaction ends, so that nobody changes what
 * one buys between this and that: others still read them and point at them.
 */
export async function planLinks(
  tx: Executor,
  of: { userId?: string; commitmentIds?: readonly string[] } = {},
): Promise<PlanLink[]> {
  return await planLinksDs(tx, of)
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
