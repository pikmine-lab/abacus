// What the architecture checks read of the repository, the same for each.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Tests, drivers and what a tool writes: no check looks there. */
export const OUT_OF_SCOPE = /(^|\/)(node_modules|\.next|coverage|test|driver)\/|\.test\.[cm]?[jt]sx?$/

/** A script the checks read. */
export const isSource = (path) => /\.[cm]?[jt]sx?$/.test(path) && !OUT_OF_SCOPE.test(path)

export const readJson = (root, path) => JSON.parse(readFileSync(join(root, path), 'utf8'))

export const foldersOf = (root, parent) =>
  readdirSync(join(root, parent), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)

/** The scripts under a folder, by their path from the root. None when the folder is not there. */
export function sourcesIn(root, folder) {
  if (!existsSync(join(root, folder))) return []
  return readdirSync(join(root, folder), { recursive: true })
    .map((file) => `${folder}/${file}`)
    .filter(isSource)
    .sort()
}

/** A check that reads nothing passes whatever the code does: say so instead. */
export const nothingToCheck = (place) => ({
  code: 'nothing_to_check',
  file: place,
  message:
    'no source file was found here, so this check looked at nothing. Point it to where the code went, or remove from architecture/ and from the check what no longer exists.',
})
