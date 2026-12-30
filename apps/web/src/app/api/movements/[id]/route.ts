import { movementDetail } from '@/lib/movement-detail'
import { currentContext } from '@/lib/request-context'
import { idParam } from '@/lib/utils'

/**
 * One movement, for its reading panel. A route rather than a server action
 * because it reads and is fetched on opening, not posted: opening a movement
 * reads that movement alone, never the page around it.
 */
export async function GET(_request: Request, ctx: RouteContext<'/api/movements/[id]'>): Promise<Response> {
  const context = await currentContext()
  if (!context) return new Response('Unauthorized', { status: 401 })

  const id = idParam((await ctx.params).id)
  const detail = id ? await movementDetail(context, id) : null
  if (!detail) return new Response('Not found', { status: 404 })
  return Response.json(detail)
}
