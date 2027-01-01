import { compact, type Executor } from '../client.ts'

/** The columns of a commitment that belong to the modules still to come: its activity, and the asset a plan buys. */
export interface CommitmentLinks {
  activityId: string | null
  assetId: string | null
}

export async function commitmentLinks(
  sql: Executor,
  userId: string,
  ids: readonly string[] | undefined,
): Promise<(CommitmentLinks & { id: string })[]> {
  if (ids?.length === 0) return []
  return await sql<(CommitmentLinks & { id: string })[]>`
    select id, activity_id, asset_id from commitments.commitment
    where user_id = ${userId} ${ids ? sql`and id in ${sql(ids)}` : sql``}
  `
}

/** What placements buy, as the column of the commitment says it, each commitment held against changes. */
export interface PlanLink {
  userId: string
  commitmentId: string
  assetId: string
}

export async function planLinks(
  tx: Executor,
  { userId, commitmentIds }: { userId?: string | undefined; commitmentIds?: readonly string[] | undefined },
): Promise<PlanLink[]> {
  return await tx<PlanLink[]>`
    select user_id, id as commitment_id, asset_id from commitments.commitment
    where asset_id is not null
      ${userId === undefined ? tx`` : tx`and user_id = ${userId}`}
      ${commitmentIds ? tx`and id = any(${[...commitmentIds]}::uuid[])` : tx``}
    order by id for share
  `
}

/** Writes the links given, once checked. False when the commitment is missing or someone else's. */
export async function writeCommitmentLinks(
  tx: Executor,
  userId: string,
  id: string,
  links: { activityId?: string | null | undefined; assetId?: string | undefined },
): Promise<boolean> {
  const written = await tx`
    update commitments.commitment set ${tx({ ...compact(links), updatedAt: new Date() })}
    where user_id = ${userId} and id = ${id}
  `
  return written.count > 0
}

/**
 * The plans that buy an asset, cancelled ones included: a plan that ran is part
 * of the history even once stopped, and its occurrences name the asset.
 */
export async function countPlansForAsset(tx: Executor, assetId: string): Promise<number> {
  const [row] = await tx<[{ count: number }]>`
    select count(*)::int as count from commitments.commitment where asset_id = ${assetId}
  `
  return row.count
}

/**
 * Keeps these commitments until the transaction ends, from whoever wants to
 * change them whole: gestures hold them first, so none is then halfway through
 * the movements of one of these. They are still read, and pointed at.
 */
export async function keepCommitments(tx: Executor, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  await tx`select from commitments.commitment where id in ${tx(ids)} order by id for key share`
}
