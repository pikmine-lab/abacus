import { type Context, categories, createCategory, editCategory } from '@abacus/application'
import { CATEGORY_SORTS, DEFAULT_CATEGORY_SORT, sortCategories } from '@abacus/application/vocabulary'
import { resolveSort } from '@abacus/core/domain/sort'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { requireCategoryByName } from '../resolve.ts'
import { clearable, fail, ok, orderedBy, run, sortDirection } from './shared.ts'

export function registerCategoryTools(server: McpServer, context: Context): void {
  server.registerTool(
    'manage_categories',
    {
      description:
        "Manages expense and income categories (the user's vocabulary, flat, with an optional group). Actions: list, create, update (rename it, or change its group). Renaming propagates on its own: the movements filed under a category point at it, not at its name. Never invent a category close to an existing one: list first, and ask the user when in doubt. Internal transfers never have a category. list comes back grouped, then alphabetical inside each group, the order the user reads them in; sortBy: name lists them flat instead, and the answer repeats the order used.",
      inputSchema: z.object({
        action: z.enum(['list', 'create', 'update']),
        sortBy: z
          .enum(['group', 'name'])
          .optional()
          .describe('list: grouped (default) or alphabetical; the group order lists what is filed together'),
        direction: sortDirection,
        name: z.string().optional().describe('create: the name; update: the category to correct'),
        newName: z.string().optional().describe('update: the corrected name'),
        group: z
          .string()
          .optional()
          .describe('create/update: optional group (e.g. "Everyday life"), or "none" to clear it'),
      }),
    },
    async (a) =>
      run(async () => {
        if (a.action === 'list') {
          const sort = resolveSort(CATEGORY_SORTS, DEFAULT_CATEGORY_SORT, a.sortBy, a.direction)
          return ok({
            order: orderedBy(sort),
            categories: sortCategories(await categories(context, {}), sort).map((c) => ({
              name: c.name,
              group: c.groupLabel ?? undefined,
            })),
          })
        }
        if (!a.name) return fail(`${a.action} requires name.`)
        if (a.action === 'create') {
          const category = await createCategory(context, { name: a.name, groupLabel: a.group || null })
          return ok({ categoryId: category.id, name: category.name })
        }
        const target = await requireCategoryByName(context.userId, a.name)
        const updated = await editCategory(context, {
          id: target.id,
          name: a.newName,
          groupLabel: a.group === '' ? null : clearable(a.group),
        })
        return ok({ categoryId: updated.id, name: updated.name, group: updated.groupLabel ?? undefined })
      }),
  )
}
