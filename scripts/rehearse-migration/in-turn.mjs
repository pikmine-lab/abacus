// What each payment of a purchase should get of the money received for it, when
// that money goes to the payments in the order they were made. Worked out here
// from what the entries say, and not by the module that does it for the
// screens: that one is what a rehearsal checks.
//
// It is about financings only. Their reserve is drawn whole, whenever the money
// came, so no day is compared; the payments come already in order, those of one
// day included.

/** An amount written with two decimals, in cents. */
const cents = (amount) => BigInt(amount.replace('.', ''))
const least = (a, b) => (a < b ? a : b)
const positive = (a) => (a > 0n ? a : 0n)
const sum = (amounts) => amounts.reduce((total, amount) => total + amount, 0n)

/**
 * In cents, by payment: `refunded`, its own refunds and its part of those of
 * the total, `drawn` from the reserve, and `net`, what it costs in the end.
 *
 * A part of the total is worked out multiplied by that total, and rounded once,
 * half a cent up. The claims are served before the reserve.
 */
function served({ payments, purchase, linked, returned }, counts) {
  const incomes = Object.values(linked).filter((row) => row.kind === 'income' && counts(row))
  const received = (picked) => sum(incomes.filter(picked).map(({ amount }) => cents(amount)))
  const claims = new Set(purchase.claims.map(({ id }) => id))
  const claimed = sum(purchase.claims.map(({ amount }) => cents(amount)))
  const total = cents(purchase.total)
  let back = received(({ share }) => claims.has(share)) * total
  let reserve = received(({ funds }) => funds === purchase.id)

  return payments.map(({ id }) => {
    const { amount, kind } = linked[id]
    const own = new Set(returned[id]?.shares.map((share) => share.id))
    const part = purchase.lines.includes(id) ? least(cents(amount) * claimed, back) : 0n
    back -= part
    const refunded = received(({ share }) => own.has(share)) + (2n * part + total) / (2n * total)
    const drawn = kind === 'expense' ? least(positive(cents(amount) - refunded), reserve) : 0n
    reserve -= drawn
    return { id, refunded, drawn, net: cents(amount) - refunded - drawn }
  })
}

/**
 * Whether a person's figures give a purchase what its payments should get, each
 * within the cent of its rounding. The list counts the ghost movements, the
 * analyses do not: both have to follow the order.
 *
 * The money is what the version before read (`old`), so what the new one no
 * longer sees is missing from a payment. A version from before the entries of
 * the commitments does not say what is owed of the total: the new one does.
 */
export function servedInTurn({ id, payments }, old, { commitments, nets, returned }) {
  const purchaseIn = (list) => list.find((commitment) => commitment.id === id)?.purchase
  const purchase = purchaseIn(old.commitments) ?? purchaseIn(commitments)
  if (!purchase || payments.some((paid) => !old.linked[paid.id])) return false
  const given = { payments, purchase: { ...purchase, id }, linked: old.linked, returned: old.returned }
  const near = (figure, expected) => {
    const off = cents(figure ?? '0.00') - expected
    return off <= 1n && off >= -1n
  }
  const listed = served(given, () => true).every(({ id, refunded, drawn }) => {
    const said = returned[id]
    // The list says what came back of an expense only when someone owes on it.
    return near(said?.drawn, drawn) && (said?.refunded == null || near(said.refunded, refunded))
  })
  // A ghost payment is in no analysis. Any other that is missing there cannot be checked, and is refused.
  const analysed = served(given, ({ ghost }) => !ghost).every(({ id, net }) =>
    id in nets ? near(nets[id], net) : old.linked[id].ghost,
  )
  return listed && analysed
}
