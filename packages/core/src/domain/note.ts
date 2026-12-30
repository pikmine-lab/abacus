import { NOTE_MAX_LENGTH } from '@abacus/ledger/vocabulary'
import { DomainError } from './errors.ts'

export { NOTE_MAX_LENGTH }

/** A note as given, refused past NOTE_MAX_LENGTH characters. */
export function boundedNote<T extends string | null | undefined>(note: T): T {
  if (typeof note === 'string' && [...note].length > NOTE_MAX_LENGTH)
    throw new DomainError('note_too_long', `A note holds ${NOTE_MAX_LENGTH} characters at most`)
  return note
}
