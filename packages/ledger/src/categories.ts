import { type Executor, Refusal } from '@abacus/platform'
import { type Category, categoryOf } from './rows.ts'

/** What an expense or an income is filed under, in the words of the person, and the group it reads in. */
export interface NewCategory {
  name: string
  groupLabel?: string | null | undefined
}

/** What a correction may touch; anything absent keeps its value. */
export interface CategoryEdit {
  name?: string
  groupLabel?: string | null
}

/** Runs a write that names a category: two of a person never share a name, whatever its case. */
async function named<T>(name: string | undefined, write: () => Promise<T>): Promise<T> {
  try {
    return await write()
  } catch (e) {
    if ((e as { code?: string }).code !== '23505') throw e
    throw new Refusal('category_exists', `A category already uses the name "${name}"`)
  }
}

/** Refuses with `category_exists`. */
export async function createCategory(tx: Executor, userId: string, input: NewCategory): Promise<Category> {
  const [category] = await named(
    input.name,
    () => tx<[Category]>`
      insert into ledger.category (user_id, name, group_label)
      values (${userId}, ${input.name}, ${input.groupLabel ?? null})
      returning id, user_id, name, group_label
    `,
  )
  return category
}

/**
 * Movements point at their category by id, so a new name reaches them all.
 * Refuses with `category_not_found` and `category_exists`.
 */
export async function editCategory(
  tx: Executor,
  userId: string,
  id: string,
  input: CategoryEdit,
): Promise<Category> {
  await named(
    input.name,
    () => tx`
      update ledger.category
      set name = ${input.name === undefined ? tx`name` : input.name},
          group_label = ${input.groupLabel === undefined ? tx`group_label` : input.groupLabel}
      where user_id = ${userId} and id = ${id}
    `,
  )
  return await categoryOf(tx, userId, id)
}

/** The category of that name, whatever its case, created without a group when there is none. */
export async function findOrCreateCategory(tx: Executor, userId: string, name: string): Promise<Category> {
  const [known] = await tx<Category[]>`
    select id, user_id, name, group_label from ledger.category
    where user_id = ${userId} and lower(name) = lower(${name})
  `
  return known ?? (await createCategory(tx, userId, { name }))
}

/** Every category of a person, group by group, those without one last. */
export async function listCategories(sql: Executor, userId: string): Promise<Category[]> {
  return await sql<Category[]>`
    select id, user_id, name, group_label from ledger.category
    where user_id = ${userId} order by group_label nulls last, name
  `
}
