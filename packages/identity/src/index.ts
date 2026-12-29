/**
 * What a person settles once about themselves and never has to say again:
 * which month they count a movement in, how the ranking is drawn, the language
 * of the web interface, and the time zone that says what day it is for them.
 *
 * - `preferences` reads all four, and never refuses.
 * - `setReading`, `setRankingView` and `setLanguage` each settle one and leave
 *   the others as they were. They refuse nothing: their values are closed, and
 *   checked where they enter.
 * - `setTimeZone` does the same with a name, and refuses what is not a time
 *   zone with `invalid_time_zone`.
 *
 * A preference is where every session starts. Switching the reading on a
 * screen holds for that session and settles nothing: a glance in the other
 * reading must not redefine what the person counts in.
 *
 * Nothing is created at sign-up. Someone who never settled anything has no row,
 * and is served exactly like someone who chose the defaults on purpose.
 */
export {
  type Preferences,
  preferences,
  setLanguage,
  setRankingView,
  setReading,
  setTimeZone,
} from './preferences.ts'
export {
  LANGUAGES,
  type Language,
  RANKING_VIEWS,
  type RankingView,
  READINGS,
  type Reading,
} from './vocabulary.ts'
