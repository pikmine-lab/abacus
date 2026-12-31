/** An occurrence of a commitment, as the money received for it is attributed. */
export interface PaidOccurrence {
  movementId: string
  /** Its place in the contract; null outside a financing. */
  position: number | null
  /** Its place by day of payment, then by entry, then by id. */
  rank: number
}

/**
 * The occurrences in the order the money received is attributed to them: the
 * order they were paid in. Paying one never changes what the ones paid before it
 * cost, whatever order the contract lists them in.
 *
 * This rule is written here and nowhere else.
 */
export function inTurn<T extends PaidOccurrence>(paid: readonly T[]): T[] {
  return paid.toSorted((a, b) => a.rank - b.rank)
}
