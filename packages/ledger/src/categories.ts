import { type Executor, Refusal } from '@abacus/platform'
import { claim, holds, NOBODY } from './names.ts'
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

/** The categories of that name, the one that holds it as it is given first. */
const named = (sql: Executor, userId: string, name: string) => sql<Category[]>`
  select id, user_id, name, group_label from ledger.category
  where user_id = ${userId} and ${holds(sql, 'name', name)}
  order by lower(name) = lower(${name}) desc, name, id
`

const taken = (name: string | undefined) =>
  new Refusal('category_exists', `A category already uses the name "${name}"`)

/** Refuses with `category_exists`. */
export async function createCategory(tx: Executor, userId: string, input: NewCategory): Promise<Category> {
  const [category] = await claim(
    taken(input.name),
    named(tx, userId, input.name),
    null,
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
  await categoryOf(tx, userId, id)
  await claim(
    taken(input.name),
    input.name === undefined ? NOBODY : named(tx, userId, input.name),
    id,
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
  const [known] = await named(tx, userId, name)
  return known ?? (await createCategory(tx, userId, { name }))
}

/** Every category of a person, group by group, those without one last. */
export async function listCategories(sql: Executor, userId: string): Promise<Category[]> {
  return await sql<Category[]>`
    select id, user_id, name, group_label from ledger.category
    where user_id = ${userId} order by group_label nulls last, name
  `
}
