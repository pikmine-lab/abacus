import { searchInstruments } from '@abacus/application'
import { currentContext } from '@/lib/request-context'

/**
 * Instrument search, for the panel that declares a holding. A route rather than
 * a server action because it answers keystrokes: the field queries as the user
 * types, and an action per keystroke would serialize behind the previous one.
 */
export async function GET(request: Request): Promise<Response> {
  const context = await currentContext()
  if (!context) return new Response('Unauthorized', { status: 401 })

  const query = new URL(request.url).searchParams.get('q') ?? ''
  try {
    return Response.json(await searchInstruments(context, { query }))
  } catch {
    // Both sources are unofficial or rate-limited: an empty list lets the field
    // say "nothing found" instead of breaking the panel around it.
    return Response.json([])
  }
}
