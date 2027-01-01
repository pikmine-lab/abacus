/** What the first person of entries.test.ts owns, by id. */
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
  /** A subscription paid from `account` to `actor`, which nothing has paid yet. */
  commitment: string
  /** A financing paid from `account` to `actor`, and its next installment, the only one due. */
  financing: string
  installment: string
  /** An investment plan from `account` to `investment`, which buys `asset`. */
  plan: string
  /** What `otherActor` owes of an expense of its own, half of it paid back. */
  share: string
  /** The income from `otherActor` that paid back that half. */
  refund: string
  /** An income from `actor`, received for `commitment`. */
  reserve: string
  /** A personal activity, open. */
  activity: string
  /** An asset nobody quotes, without any operation. */
  asset: string
  /** Another one, which no investment plan buys. */
  followed: string
  /** A fee of an investment account of its own, with the cash it moved. */
  operation: string
}

/**
 * For entries.test.ts, which calls every entry on what a person recorded as someone else:
 * by the name of an entry, an input it accepts from the person who owns this.
 *
 * An input that names one of these ids has to be refused as something that does
 * not exist. One that names none has to be accepted, and to touch nothing here.
 */
export type Trials = Readonly<Record<string, (owned: Owned) => unknown>>
