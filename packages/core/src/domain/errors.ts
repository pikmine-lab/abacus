// By its own path: components of the web app load this file, and the platform's
// main entry would bring them the database driver.
import { Refusal } from '@abacus/platform/refusals'

/**
 * Business rule violation, meant to cross the service boundary. The API and
 * MCP layers map `code` to a message that tells the caller what to do instead;
 * anything else that escapes a service is a bug.
 */
export class DomainError extends Error {
  readonly code: string
  readonly values: Readonly<Record<string, string>>

  constructor(code: string, message: string, values: Readonly<Record<string, string>> = {}) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.values = values
  }
}

/**
 * Runs what calls a module. Its refusal comes out as the services raise theirs,
 * same code and same message: whoever calls a service only knows DomainError,
 * and a batch that catches it line by line would stop halfway on anything else.
 */
export async function throughModule<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    throw e instanceof Refusal ? new DomainError(e.code, e.message, e.values) : e
  }
}

/**
 * Rethrows a PostgreSQL unique violation as the domain rule it broke. The
 * uniqueness of a name is a model constraint, so the caller gets something it
 * can act on instead of a driver error.
 */
export function rethrowUnique(e: unknown, code: string, message: string): never {
  if ((e as { code?: string }).code === '23505') throw new DomainError(code, message)
  throw e
}
