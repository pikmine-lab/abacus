import { isReady } from '../../../lib/startup.ts'

// Read on each call: what it answers changes while the server runs.
export const dynamic = 'force-dynamic'

/** Whether the server has done what it does when it starts, and nothing else: anyone can read it. */
export function GET(): Response {
  return new Response(null, { status: isReady() ? 200 : 503, headers: { 'cache-control': 'no-store' } })
}
