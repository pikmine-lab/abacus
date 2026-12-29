import { contextFor, setTimeZone } from '@abacus/application'
import { auth } from '@abacus/auth'
import { toNextJsHandler } from 'better-auth/next-js'

const handler = toNextJsHandler(auth)

export const GET = handler.GET

export async function POST(request: Request): Promise<Response> {
  const response = await handler.POST(request)
  const timeZone = request.headers.get('x-time-zone')
  if (timeZone && response.ok && new URL(request.url).pathname.endsWith('/sign-up/email'))
    await startInTimeZone(timeZone, response)
  return response
}

/**
 * Settles the time zone of an account just created. Done here, before
 * answering, because the page may leave as soon as it is answered: signing up
 * on the way to an AI client goes straight on to the authorization.
 *
 * The account is read from the session its creation opened, the one thing the
 * answer always carries: on that same way, its body only says where to go next.
 */
async function startInTimeZone(timeZone: string, created: Response): Promise<void> {
  const cookie = created.headers
    .getSetCookie()
    .map((line) => line.split(';', 1)[0])
    .join('; ')
  try {
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) })
    if (session) await setTimeZone(await contextFor(session.user.id), { timeZone })
  } catch {
    // The account exists and stays on the time zone of the instance, which the
    // person can change: nothing here is worth failing a sign-up.
  }
}
