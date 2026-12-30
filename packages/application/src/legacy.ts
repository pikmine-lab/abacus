import { DomainError } from '@abacus/core/domain/errors'
import { REFUSAL_CODES, Refusal } from '@abacus/platform'

/**
 * Runs what calls packages/core. A refusal of the old code comes out as one of
 * the application layer, same code and same message, when the register has that
 * code. Any other goes through as it is, and the entry logs it: interfaces have
 * no text for it, so it has to be registered.
 */
export async function throughLegacy<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    const code = error instanceof DomainError && REFUSAL_CODES.find((known) => known === error.code)
    throw code ? new Refusal(code, error.message, error.values) : error
  }
}
