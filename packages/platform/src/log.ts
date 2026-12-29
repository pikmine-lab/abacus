const LOG_IDS = ['userId', 'entry', 'code'] as const

/** What may be logged: identifiers, never an amount, a label or anything a person entered. */
export type LogIds = Partial<Record<(typeof LOG_IDS)[number], string>>

/**
 * Writes one event as a line of JSON on stderr. The fields are picked by name:
 * an object holding more than identifiers compiles when it was built beforehand.
 */
export function logEvent(event: string, ids: LogIds): void {
  const picked = Object.fromEntries(LOG_IDS.map((name) => [name, ids[name]]))
  process.stderr.write(`${JSON.stringify({ event, ...picked })}\n`)
}
