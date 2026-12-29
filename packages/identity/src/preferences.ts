import { parseTimeZone } from '@abacus/kernel'
import { defaultTimeZone, type Executor, Refusal, type TimeZone } from '@abacus/platform'
import type { Language, RankingView, Reading } from './vocabulary.ts'

export interface Preferences {
  /** The reading a session starts in. */
  reading: Reading
  rankingView: RankingView
  /** Null when the person never chose: the interface follows their browser. */
  language: Language | null
  /** Theirs, or the one of the instance while they have not chosen. */
  timeZone: TimeZone
}

/** What someone settled, null where they never chose. */
type Settled = Omit<Preferences, 'timeZone'> & { timeZone: TimeZone | null }

const NOTHING_SETTLED: Settled = { reading: 'cash', rankingView: 'strip', language: null, timeZone: null }

/**
 * Everything a person settled, completed by the defaults. Never refuses:
 * someone without a row is served the defaults, in the time zone of the
 * instance.
 */
export async function preferences(sql: Executor, userId: string): Promise<Preferences> {
  const [row = NOTHING_SETTLED] = await sql<Settled[]>`
    select reading, ranking_view, language, time_zone from identity.user_preference where user_id = ${userId}
  `
  return { ...row, timeZone: row.timeZone ?? defaultTimeZone() }
}

/** Settles which month the person counts a movement in. */
export async function setReading(tx: Executor, userId: string, reading: Reading): Promise<void> {
  await settle(tx, userId, { reading })
}

/** Settles how the ranking is drawn. A display: it never changes what the ranking says. */
export async function setRankingView(tx: Executor, userId: string, view: RankingView): Promise<void> {
  await settle(tx, userId, { rankingView: view })
}

/**
 * Settles the language of the web interface, or hands the choice back to the
 * browser with null. A display: it changes the words around the figures, never
 * the data.
 */
export async function setLanguage(tx: Executor, userId: string, language: Language | null): Promise<void> {
  await settle(tx, userId, { language })
}

/**
 * Settles the time zone the person's current day is read in, kept under its
 * canonical name. No date they declared moves. Refuses with `invalid_time_zone`
 * a name that is unknown or empty, and an offset such as `+01:00`, which
 * follows the clock changes of no place.
 */
export async function setTimeZone(tx: Executor, userId: string, timeZone: string): Promise<void> {
  const canonical = parseTimeZone(timeZone)
  if (!canonical) throw new Refusal('invalid_time_zone', 'A time zone is an IANA name, such as Europe/Paris')
  await settle(tx, userId, { timeZone: canonical })
}

/** Writes one preference, creating the row on the way: the first one settled is also its first existence. */
async function settle(tx: Executor, userId: string, change: Partial<Settled>): Promise<void> {
  await tx`
    insert into identity.user_preference ${tx({ userId, ...change })}
    on conflict (user_id) do update set ${tx(change)}, updated_at = now()
  `
}
