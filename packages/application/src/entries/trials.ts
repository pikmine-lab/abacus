/** What the first person of entries.test.ts owns in the ledger, by id. */
export interface Owned {
  account: string
  /** An investment account, without any operation. */
  investment: string
  actor: string
  otherActor: string
  category: string
  /** A deferred card of `account`, and its statement, which has no debit day yet. */
  card: string
  statement: string
  /** An expense from `account` to `actor`, under `category`. */
  movement: string
  /** A balance check of `account`, with a gap that nothing settles. */
  check: string
}

/**
 * For entries.test.ts, which calls every entry of the ledger as someone else:
 * by the name of an entry, an input it accepts from the person who owns this.
 *
 * An input that names one of these ids has to be refused as something that does
 * not exist. One that names none has to be accepted, and to touch nothing here.
 */
export type Trials = Readonly<Record<string, (owned: Owned) => unknown>>
