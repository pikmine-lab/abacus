import { readFileSync } from 'node:fs'
import { entries } from '@abacus/application'

/**
 * The inventory is what a person can do and read, and each of its entries is
 * served by one place: the application layer, packages/core for those that
 * architecture/legacy.json still lists, or the authentication. An entry known
 * on one side only, or served twice, is refused with entry_without_inventory:
 * no case would play it, or the list would keep a line that no longer holds.
 */

/** What Better Auth serves through @abacus/auth, which is no entry of the application layer. */
const AUTH = [
  'auth.sign-up',
  'auth.sign-in',
  'auth.sign-out',
  'auth.consent',
  'connection.revoke',
  'connections',
]

const LEGACY = 'architecture/legacy.json'

export interface Served {
  application: readonly { entryName: string; kind: 'gesture' | 'query' }[]
  legacy: string[]
  auth: string[]
}

/** The entries as the repository serves them. */
export function servedEntries(): Served {
  const legacy = JSON.parse(readFileSync(new URL(`../../../../${LEGACY}`, import.meta.url), 'utf8'))
  return { application: entries, legacy: legacy.entries, auth: AUTH }
}

export function servingProblems(
  inventory: { gestures: Record<string, unknown>; informations: Record<string, unknown> },
  { application, legacy, auth }: Served,
): string[] {
  const refused = (what: string, why: string) => `entry_without_inventory ${what}: ${why}`
  const listed = new Set([...Object.keys(inventory.gestures), ...Object.keys(inventory.informations)])
  const migrated = new Set(application.map(({ entryName }) => entryName))
  const elsewhere = [...legacy, ...auth]
  return [
    ...application.flatMap(({ entryName, kind }) => {
      const [place, name] =
        kind === 'gesture' ? (['gestures', 'gesture'] as const) : (['informations', 'information'] as const)
      return entryName in inventory[place]
        ? []
        : [
            refused(
              `${name} ${entryName}`,
              `the application layer has it, and \`${place}\` of packages/use-cases/src/inventory does not. Add it there, with the case that plays it.`,
            ),
          ]
    }),
    ...elsewhere
      .filter((name) => !listed.has(name))
      .map((name) =>
        refused(
          name,
          `${LEGACY} or the authentication lists it, and the inventory does not. Remove the line.`,
        ),
      ),
    ...elsewhere
      .filter((name) => migrated.has(name))
      .map((name) => refused(name, `the application layer serves it now. Remove it from ${LEGACY}.`)),
    ...[...listed]
      .filter((name) => !migrated.has(name) && !elsewhere.includes(name))
      .map((name) =>
        refused(name, 'nothing serves it. Write it in packages/application with defineEntry, or remove it.'),
      ),
  ]
}
