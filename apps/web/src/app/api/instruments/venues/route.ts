import { instrumentVenues } from '@abacus/application'
import { currentContext } from '@/lib/request-context'

/**
 * The venues of one fund, fetched only when someone asks to see them. Listing
 * them for every result would cost a search and a price per venue on each
 * keystroke, for information almost nobody needs: the euro line is picked
 * anyway, and the others exist to be checked, not browsed.
 */
export async function GET(request: Request): Promise<Response> {
  const context = await currentContext()
  if (!context) return new Response('Unauthorized', { status: 401 })

  const fund = new URL(request.url).searchParams.get('fund') ?? ''
  try {
    return Response.json(await instrumentVenues(context, { fund }))
  } catch {
    return Response.json([])
  }
}
