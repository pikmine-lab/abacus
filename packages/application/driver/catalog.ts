import {
  addAlias,
  categories,
  contextFor,
  createActor,
  createCategory,
  declareMovement,
  editActor,
  editCategory,
  listActors,
  mergeActors,
} from '@abacus/application'
import { sortCategories } from '@abacus/application/vocabulary'
import { countReattachableMovements, reattachActorHistory } from '@abacus/core/services/actors'
import { listActivities, sortByName } from '@abacus/core/services/catalog'
import type { Steps } from '@abacus/use-case-language'
import type { PreparationContext } from './context.ts'

export function catalogSteps({ user, accountId }: PreparationContext): Partial<Steps> {
  async function actor(name: string) {
    const found = (await listActors(await contextFor(user.id), {})).actors.find((a) => a.name === name)
    if (!found) throw new Error(`no actor named "${name}"`)
    return found
  }

  async function activityId(name: string | null | undefined): Promise<string | null | undefined> {
    if (!name) return name
    const found = (await listActivities(user.id)).find((a) => a.name === name)
    if (!found) throw new Error(`no activity named "${name}"`)
    return found.id
  }

  return {
    async createCategory({ name, group }) {
      await createCategory(await contextFor(user.id), { name, groupLabel: group })
    },
    async editCategory({ category, name, group }) {
      const context = await contextFor(user.id)
      const found = (await categories(context, {})).find((c) => c.name === category)
      if (!found) throw new Error(`no category named "${category}"`)
      await editCategory(context, { id: found.id, name, groupLabel: group })
    },
    async readCategories() {
      const listed = await categories(await contextFor(user.id), {})
      return sortCategories(listed).map((c) => ({ name: c.name, group: c.groupLabel }))
    },
    async createActor(name) {
      await createActor(await contextFor(user.id), { name })
    },
    async editActor({ actor: name, name: newName, activity }) {
      const found = await actor(name)
      await editActor(await contextFor(user.id), {
        id: found.id,
        name: newName,
        activityId: await activityId(activity),
      })
    },
    async addAlias({ actor: name, alias }) {
      await addAlias(await contextFor(user.id), { id: (await actor(name)).id, alias })
    },
    async mergeActors({ keep, absorb }) {
      await mergeActors(await contextFor(user.id), {
        keepId: (await actor(keep)).id,
        absorbedId: (await actor(absorb)).id,
      })
    },
    async reattachActorHistory(name) {
      await reattachActorHistory(user.id, (await actor(name)).id, {})
    },
    async readActors() {
      const activities = new Map((await listActivities(user.id)).map((a) => [a.id, a.name]))
      const { actors } = await listActors(await contextFor(user.id), {})
      return sortByName(actors).map((a) => ({
        name: a.name,
        activity: a.activityId ? (activities.get(a.activityId) ?? null) : null,
        aliases: a.aliases,
      }))
    },
    async previewReattachActorHistory(name) {
      const { count, since } = await countReattachableMovements(user.id, (await actor(name)).id, {})
      return { movements: count, since }
    },
    async declareExpenseToUnknownPayee({ account, amount, payee, on }) {
      await declareMovement(await contextFor(user.id), {
        happenedOn: on,
        ...amount,
        sourceAccountId: await accountId(account),
        targetActor: { name: payee, create: true },
      })
    },
  }
}
