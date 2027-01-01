// Figures as integers, to work out exactly what a version should read.
//
// Amounts are in cents, quantities and prices of one unit in their eighth
// decimal. Nothing is rounded before the end.

/** A figure as it is written, with the decimals it has. */
export const integer = (text) => BigInt(text.replace('.', ''))

/** An integer as a figure with that many decimals. */
export function written(figure, decimals) {
  const digits = `${figure < 0n ? -figure : figure}`.padStart(decimals + 1, '0')
  return `${figure < 0n ? '-' : ''}${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`
}
export const euros = (cents) => written(cents, 2)

export const sum = (figures) => figures.reduce((total, figure) => total + figure, 0n)

/** A quantity multiplied by the price of one unit counts that many to a cent. */
export const PARTS = 10n ** 14n

/** A fraction to the nearest integer, a half away from zero. `halfway` says it fell on one. */
export function rounded(numerator, denominator) {
  const twice = 2n * (numerator < 0n ? -numerator : numerator) + denominator
  const nearest = twice / (2n * denominator)
  return { figure: numerator < 0n ? -nearest : nearest, halfway: twice % (2n * denominator) === 0n }
}
