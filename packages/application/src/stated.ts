import { compact } from '@abacus/platform'

/** The same fields, each absent rather than `undefined`. */
type Stated<T> = { [K in keyof T]: Exclude<T[K], undefined> }

/**
 * What an input says, without the fields it leaves `undefined`: a module reads
 * an absent field as kept or by default, and its types refuse the other form.
 */
export const stated = <T extends object>(input: T) => compact(input) as Stated<T>
