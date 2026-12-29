import { type Context, contextFor } from '@abacus/application'
import { auth } from '@abacus/auth'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { cache } from 'react'

/**
 * The person the request is from, with their time zone and their current day,
 * or null when nobody is signed in. Read once for a whole page, so everything
 * on a screen is on the same day. React keeps it for the time of a render
 * only: a server action reads it again at each call.
 */
export const currentContext = cache(async (): Promise<Context | null> => {
  const session = await auth.api.getSession({ headers: await headers() })
  return session && contextFor(session.user.id)
})

/** The same, for what only a signed-in person reaches: anyone else is sent to the sign-in page. */
export async function requestContext(): Promise<Context> {
  return (await currentContext()) ?? redirect('/login')
}
