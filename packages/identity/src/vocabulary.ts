/**
 * The values a preference takes. Nothing here reaches the database, so a
 * component running in the browser can import it.
 */

/** Which month a movement counts in: the one the money moved in, or the one it is about. */
export const READINGS = ['cash', 'accrual'] as const
export type Reading = (typeof READINGS)[number]

/** How the Analyse screen draws its ranking: one bar cut into shares, or one bar per line. */
export const RANKING_VIEWS = ['strip', 'bars'] as const
export type RankingView = (typeof RANKING_VIEWS)[number]

/** The languages the web interface ships a catalog for. */
export const LANGUAGES = ['fr', 'en'] as const
export type Language = (typeof LANGUAGES)[number]
