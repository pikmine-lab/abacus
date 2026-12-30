import { Refusal } from '@abacus/application'
import { checkPage } from '@/lib/balance-checks'
import { currentContext } from '@/lib/request-context'

/**
 * The older checks of an account, for the history that is open on it. A route
 * rather than a server action because it only reads, and the page around the
 * history does not change.
 */
export async function GET(request: Request): Promise<Response> {
  const context = await currentContext()
  if (!context) return new Response('Unauthorized', { status: 401 })

  const params = new URL(request.url).searchParams
  try {
    return Response.json(
      await checkPage(context, params.get('account') ?? '', params.get('after') ?? undefined),
    )
  } catch (error) {
    // Someone else's account, or a place in the list that no page gave.
    if (error instanceof Refusal) return new Response(error.code, { status: 400 })
    throw error
  }
}
