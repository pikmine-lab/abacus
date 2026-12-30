import { Refusal } from '@abacus/application'
import { movementPage } from '@/lib/movement-rows'
import { currentContext } from '@/lib/request-context'

/**
 * The following movements of a list that is open. A route rather than a server
 * action because it only reads, and the page around the list does not change.
 * Posted, although it reads: the place to read from holds in clear the name the
 * list is sorted on there, which an address would leave in histories and logs.
 */
export async function POST(request: Request): Promise<Response> {
  const context = await currentContext()
  if (!context) return new Response('Unauthorized', { status: 401 })

  try {
    // Whatever was posted, the entry judges it: what is no JSON is no selection either.
    const page = await movementPage(context, await request.json().catch(() => null))
    return Response.json(page, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    if (error instanceof Refusal) return new Response(error.code, { status: 400 })
    throw error
  }
}
