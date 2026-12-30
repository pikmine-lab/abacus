/** Called by Next when the server starts, and by `next build`, which has no database. */
export async function register(): Promise<void> {
  if (process.env.NEXT_PHASE === 'phase-production-build') return
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { catchUp } = await import('./lib/startup.ts')
    // Not awaited: Next serves nothing until this function ends.
    void catchUp()
  }
}
