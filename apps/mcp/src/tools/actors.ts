import { addAlias, type Context, createActor, editActor, listActors, mergeActors } from '@abacus/application'
import { countReattachableMovements, reattachActorHistory } from '@abacus/core/services/actors'
import { listActivities } from '@abacus/core/services/catalog'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { GUIDANCE } from '../refusals.ts'
import { requireActivityByName, requireActorByName } from '../resolve.ts'
import { rate } from './catalog.ts'
import { clearable, fail, isoDate, ok, run } from './shared.ts'

function numberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value)
}

export function registerActorTools(server: McpServer, context: Context): void {
  const { userId } = context
  server.registerTool(
    'manage_actors',
    {
      description:
        "Manages the actor referential (counterparties: merchants, clients, organizations, people). Actions: list (each actor with the aliases that resolve to it), create (with aliases and an optional activity: an actor attached to an activity, e.g. a client attached to a freelance activity, passes that sphere to its movements), update (correct the canonical name, the activity, the note or the invoicing defaults), add_alias (\"Macdo\" must resolve to McDonald's), merge (absorb a duplicate: all history moves to keep, the absorbed name becomes an alias), reattach_history (move the actor's past movements onto its current activity), preview_reattach (how many movements reattach_history would move with the same actor, from and previousActivity, and the day of the oldest, changing nothing). A client of a business activity carries what it does to an invoice: the VAT it bears (invoiceVatRate, 0 for a business abroad or intra-EU) and the share it withholds and pays to the tax office in the user's name (invoiceWithholdingRate); both are percentages copied onto a new invoice as its defaults, and both depend on the payer, which is why they live here and not on the activity. A corrected name replaces the former one, which stops resolving: that is what fixes a typo. A name that really was in use is kept with add_alias instead. The movements already written keep the activity they were written with: attaching an activity to an actor never reclassifies its history as a side effect, because a movement may carry an activity the user set on purpose. update answers movementsLeftBehind, the past movements that still carry what the actor passed on before (no activity, or its former one): tell the user, and on their say-so call reattach_history (preview_reattach first when they want the count for another scope), which takes exactly those (optionally from a date) and never a movement set to another activity. The cleanliness of this referential drives every analysis: merge duplicates as soon as they appear.",
      inputSchema: z.object({
        action: z.enum([
          'list',
          'create',
          'update',
          'add_alias',
          'merge',
          'reattach_history',
          'preview_reattach',
        ]),
        name: z.string().optional().describe('create: canonical name'),
        newName: z.string().optional().describe('update: the corrected canonical name'),
        aliases: z.array(z.string()).optional().describe('create: initial aliases'),
        activity: z
          .string()
          .optional()
          .describe('create/update: activity passed on to this actor\'s movements, or "none" to detach it'),
        note: z.string().optional().describe('create/update: free note, or "none" to clear it'),
        invoiceVatRate: rate.describe(
          'create/update: percent of VAT this client bears on an invoice, proposed on each new one; null to clear',
        ),
        invoiceWithholdingRate: rate.describe(
          "create/update: percent this client keeps back from an invoice and pays to the tax office in the user's name; null to clear",
        ),
        actor: z
          .string()
          .optional()
          .describe('update/add_alias/reattach_history/preview_reattach: target actor'),
        from: isoDate
          .optional()
          .describe('reattach_history/preview_reattach: only the movements from this day on'),
        previousActivity: z
          .string()
          .optional()
          .describe(
            'reattach_history/preview_reattach: the activity the actor was attached to before the change, as update knew it. The movements still carrying it were inheriting it and come along; without it, only the movements carrying no activity are taken.',
          ),
        alias: z.string().optional().describe('add_alias: the new alias'),
        keep: z.string().optional().describe('merge: the actor to keep'),
        absorb: z
          .string()
          .optional()
          .describe('merge: the duplicate to absorb (its name becomes an alias of keep)'),
      }),
    },
    async (a) =>
      run(async () => {
        if (a.action === 'list') {
          const [{ actors }, activities] = await Promise.all([
            listActors(context, {}),
            listActivities(userId),
          ])
          const activityName = new Map(activities.map((act) => [act.id, act.name]))
          return ok(
            actors.map((actor) => ({
              name: actor.name,
              aliases: actor.aliases,
              activity: actor.activityId ? activityName.get(actor.activityId) : undefined,
              note: actor.note ?? undefined,
              invoiceVatRate: actor.invoiceVatRate !== null ? Number(actor.invoiceVatRate) : undefined,
              invoiceWithholdingRate:
                actor.invoiceWithholdingRate !== null ? Number(actor.invoiceWithholdingRate) : undefined,
            })),
          )
        }
        if (a.action === 'create') {
          if (!a.name) return fail('create requires name.')
          const actor = await createActor(context, {
            name: a.name,
            aliases: a.aliases,
            activityId: a.activity ? (await requireActivityByName(userId, a.activity)).id : undefined,
            note: a.note,
            invoiceVatRate: a.invoiceVatRate,
            invoiceWithholdingRate: a.invoiceWithholdingRate,
          })
          return ok({ actorId: actor.id, name: actor.name })
        }
        if (a.action === 'update') {
          if (!a.actor) return fail('update requires actor: the actor to correct.')
          const target = (await requireActorByName(userId, a.actor)).actor
          const activity = clearable(a.activity)
          const updated = await editActor(context, {
            id: target.id,
            name: a.newName,
            activityId: activity ? (await requireActivityByName(userId, activity)).id : activity,
            note: clearable(a.note),
            invoiceVatRate: a.invoiceVatRate,
            invoiceWithholdingRate: a.invoiceWithholdingRate,
          })
          return ok({
            actorId: updated.id,
            name: updated.name,
            invoiceVatRate: numberOrNull(updated.invoiceVatRate) ?? undefined,
            invoiceWithholdingRate: numberOrNull(updated.invoiceWithholdingRate) ?? undefined,
            movementsLeftBehind: updated.leftBehind,
            note:
              updated.leftBehind > 0
                ? await leftBehindNote(userId, updated.name, updated.leftBehind, target.activityId)
                : undefined,
          })
        }
        if (a.action === 'preview_reattach') {
          if (!a.actor) return fail('preview_reattach requires actor.')
          const target = (await requireActorByName(userId, a.actor)).actor
          // What reattach_history would refuse has nothing to preview.
          if (!target.activityId) return fail(GUIDANCE.actor_has_no_activity!)
          const previousActivityId = a.previousActivity
            ? (await requireActivityByName(userId, a.previousActivity)).id
            : undefined
          const [scope, activities] = await Promise.all([
            countReattachableMovements(userId, target.id, { from: a.from, previousActivityId }),
            listActivities(userId),
          ])
          return ok({
            actor: target.name,
            activity: activities.find((act) => act.id === target.activityId)?.name,
            movementsToReattach: scope.count,
            ...(scope.since ? { since: scope.since } : {}),
          })
        }
        if (a.action === 'reattach_history') {
          if (!a.actor) return fail('reattach_history requires actor.')
          const target = (await requireActorByName(userId, a.actor)).actor
          const moved = await reattachActorHistory(userId, target.id, {
            from: a.from,
            previousActivityId: a.previousActivity
              ? (await requireActivityByName(userId, a.previousActivity)).id
              : undefined,
          })
          return ok({ actor: target.name, movementsReattached: moved })
        }
        if (a.action === 'add_alias') {
          if (!a.actor || !a.alias) return fail('add_alias requires actor and alias.')
          const target = (await requireActorByName(userId, a.actor)).actor
          await addAlias(context, { id: target.id, alias: a.alias })
          return ok({ actor: target.name, alias: a.alias })
        }
        if (!a.keep || !a.absorb) return fail('merge requires keep and absorb.')
        const keep = (await requireActorByName(userId, a.keep)).actor
        const absorb = (await requireActorByName(userId, a.absorb)).actor
        const merged = await mergeActors(context, { keepId: keep.id, absorbedId: absorb.id })
        return ok({
          kept: merged.name,
          absorbed: absorb.name,
          note: `"${absorb.name}" is now an alias of "${merged.name}".`,
        })
      }),
  )
}

/**
 * What an activity change left where it was, and the call that takes it
 * along. The former activity is named here because only this moment knows it.
 */
async function leftBehindNote(
  userId: string,
  actor: string,
  count: number,
  previousActivityId: string | null,
): Promise<string> {
  const previous = previousActivityId
    ? (await listActivities(userId)).find((act) => act.id === previousActivityId)?.name
    : undefined
  const carried = previous ? `still carry "${previous}"` : 'carry no activity'
  const args = previous ? `actor "${actor}" and previousActivity "${previous}"` : `actor "${actor}"`
  return `${count} past movement(s) of "${actor}" ${carried}: this update did not reclassify them. If they belong to the new activity, call reattach_history with ${args} (from narrows it to a date); movements set to another activity on purpose are left alone.`
}
