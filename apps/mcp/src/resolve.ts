import {
  accounts as accountsOf,
  type CommitmentRead,
  cards as cardsOf,
  categories as categoriesOf,
  commitments as commitmentsOf,
  contextFor,
  createActor,
  listActors,
} from '@abacus/application'
import type { Activity, Asset } from '@abacus/core/domain'
import { DomainError } from '@abacus/core/domain/errors'
import { listActivities } from '@abacus/core/services/catalog'
import { listAssets } from '@abacus/core/services/investments'
import { type InvoiceView, listInvoices } from '@abacus/core/services/invoices'

/**
 * Every tool takes names, never ids: the AI on the other side sees the user's
 * vocabulary, not the database. Resolution failures must therefore be
 * self-sufficient error messages: say what was searched, what exists or what
 * is close, and which tool fixes it.
 */

function byName<T extends { name: string }>(items: T[], name: string): T | undefined {
  const wanted = name.trim().toLowerCase()
  return items.find((i) => i.name.toLowerCase() === wanted)
}

function once<T>(read: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined
  return () => {
    answer ??= read()
    return answer
  }
}

/**
 * The lists the names of one tool call are looked up in, each read when a name
 * first needs it and kept for the others: the accounts come with their balances
 * and the cards with their statements, the commitments with all they cost, too
 * much to compute again for each line of a batch. Made inside a call that names several, never kept from one call
 * to the next. A call that creates an account, a card or a category and then
 * names it would need them read again; an actor is looked up afresh each time.
 */
export function listsFor(userId: string) {
  const context = once(() => contextFor(userId))
  return {
    accounts: once(async () => accountsOf(await context(), {})),
    cards: once(async () => cardsOf(await context(), {})),
    categories: once(async () => categoriesOf(await context(), {})),
    // Ended ones included: they are still named, to be read or refused by what they are.
    commitments: once(async () => {
      const everyOne = { activeOnly: false, sort: { field: 'next', direction: 'asc' } } as const
      return (await commitmentsOf(await context(), everyOne)).commitments
    }),
  }
}

export async function requireAccountByName(userId: string, name: string, lists = listsFor(userId)) {
  const accounts = await lists.accounts()
  const account = byName(accounts, name)
  if (!account)
    throw new DomainError(
      'account_not_found',
      `No account named "${name}". Existing accounts: ${accounts.map((a) => a.name).join(', ') || 'none'}. Create it with manage_accounts if needed.`,
    )
  return account
}

export async function requireCardByName(userId: string, name: string, lists = listsFor(userId)) {
  const cards = await lists.cards()
  const card = byName(cards, name)
  if (!card)
    throw new DomainError(
      'card_not_found',
      `No card named "${name}". Existing cards: ${cards.map((c) => c.name).join(', ') || 'none'}. Declare it with manage_cards if needed, or leave card out when the account was debited directly.`,
    )
  return card
}

export async function requireCategoryByName(userId: string, name: string, lists = listsFor(userId)) {
  const categories = await lists.categories()
  const category = byName(categories, name)
  if (!category)
    throw new DomainError(
      'category_not_found',
      `No category "${name}". Existing categories: ${categories.map((c) => c.name).join(', ') || 'none'}. Create it with manage_categories; never guess a close one.`,
    )
  return category
}

export async function requireActivityByName(userId: string, name: string): Promise<Activity> {
  const activities = await listActivities(userId)
  const activity = byName(activities, name)
  if (!activity)
    throw new DomainError(
      'activity_not_found',
      `No activity "${name}". Existing activities: ${activities.map((a) => a.name).join(', ') || 'none'}. Create it with manage_activities if intended.`,
    )
  return activity
}

/**
 * Actor resolution follows the normalization contract: exact name or alias
 * wins; otherwise the caller gets close matches and decides (reuse one, or
 * create). `createIfUnknown` short-circuits that decision for batch entry.
 */
export async function requireActorByName(
  userId: string,
  name: string,
  opts: { createIfUnknown?: boolean } = {},
): Promise<{ actor: Awaited<ReturnType<typeof createActor>>; created: boolean }> {
  const context = await contextFor(userId)
  // What no actor can be called designates nobody, and is answered as any unknown name.
  const { actors, close: nearest } = listActors.input.safeParse({ name }).success
    ? await listActors(context, { name })
    : { actors: [], close: [] }
  const [known] = actors
  if (known) return { actor: known, created: false }
  if (opts.createIfUnknown) return { actor: await createActor(context, { name }), created: true }
  const close = nearest.map((actor) => actor.name)
  throw new DomainError(
    'actor_unknown',
    close.length > 0
      ? `Unknown actor "${name}". Close existing names: ${close.join(', ')}. Reuse one of them (and record "${name}" as an alias via manage_actors), or retry with createUnknownActors: true to create it.`
      : `Unknown actor "${name}" and nothing close to it. Retry with createUnknownActors: true to create it, or create it first via manage_actors.`,
  )
}

/** Commitments are addressed by their label (or id, for disambiguation). */
export async function requireCommitment(
  userId: string,
  labelOrId: string,
  lists = listsFor(userId),
): Promise<CommitmentRead> {
  const all = await lists.commitments()
  const wanted = labelOrId.trim().toLowerCase()
  const matches = all.filter((c) => c.id === labelOrId || c.label.toLowerCase() === wanted)
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1)
    throw new DomainError(
      'commitment_ambiguous',
      `Several commitments are labeled "${labelOrId}". Use the id: ${matches.map((c) => `${c.label} (${c.id})`).join(', ')}.`,
    )
  const active = all.filter((c) => !c.cancelledOn && !c.settledOn)
  throw new DomainError(
    'commitment_not_found',
    `No commitment "${labelOrId}". Active commitments: ${active.map((c) => c.label).join(', ') || 'none'}.`,
  )
}

/** Holdings are addressed by the name the user gave them, like everything else. */
export async function requireAssetByName(userId: string, name: string): Promise<Asset> {
  const assets = await listAssets(userId)
  const asset = byName(assets, name)
  if (!asset)
    throw new DomainError(
      'asset_not_found',
      `No asset named "${name}". Held assets: ${assets.map((a) => a.name).join(', ') || 'none'}. Declare it with manage_assets before recording an operation on it.`,
    )
  return asset
}

/**
 * An invoice is addressed by its id (from list_invoices) or by the reference
 * printed on it, which is unique within an activity only: the same numbering
 * in two activities needs the activity to tell them apart.
 */
export async function requireInvoice(
  userId: string,
  idOrReference: string,
  activity?: string,
): Promise<InvoiceView> {
  const activityId = activity ? (await requireActivityByName(userId, activity)).id : undefined
  const all = await listInvoices(userId, { activityId })
  const wanted = idOrReference.trim().toLowerCase()
  const matches = all.filter((i) => i.id === idOrReference || i.reference?.toLowerCase() === wanted)
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1)
    throw new DomainError(
      'invoice_ambiguous',
      `Several invoices carry the reference "${idOrReference}", in different activities: pass activity, or use the id: ${matches.map((i) => i.id).join(', ')}.`,
    )
  throw new DomainError(
    'invoice_not_found',
    `No invoice "${idOrReference}"${activity ? ` in ${activity}` : ''}. Get its id or its exact reference from list_invoices.`,
  )
}
