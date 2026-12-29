// Every GitHub action is named by its commit: a tag is a moving target its
// owner can repoint. An image is named by its digest, for the same reason. An
// action of the repository itself (`./…`) moves with it and needs nothing.
//
// Read in the workflows and in every composite action, wherever it is.
//
// Refused: action_not_pinned.
//
// Usage: node scripts/checks/pinned-actions.mjs   (checks the files git knows of)

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const USES = /(?:^|[\s{,])["']?uses["']?\s*:\s*["']?([^\s"',}]+)/
const PINNED = /^(?:\.\/.*|docker:\/\/[^@]+@sha256:[0-9a-f]{64}|[^@]+@[0-9a-f]{40})$/

const files = execFileSync(
  'git',
  [
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    '.github/workflows/*.yml',
    '.github/workflows/*.yaml',
    ':(glob)**/action.yml',
    ':(glob)**/action.yaml',
  ],
  { encoding: 'utf8' },
)
  .split('\n')
  .filter(Boolean)

const actions = files.flatMap((file) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((text, index) => {
      const [, reference] = USES.exec(text.replace(/(^|\s)#.*/, '')) ?? []
      return reference ? [{ reference, at: `${file}:${index + 1}` }] : []
    }),
)
const loose = actions.filter(({ reference }) => !PINNED.test(reference))

if (!actions.length) {
  console.error('pinned-actions: no action found in the workflows: nothing was checked.')
  process.exitCode = 2
} else if (loose.length) {
  for (const { reference, at } of loose) console.error(`action_not_pinned: ${at}: ${reference}`)
  console.error('Name the action by the 40 characters of its commit, with its version in a comment.')
  process.exitCode = 1
} else {
  console.log(`${actions.length} actions checked.`)
}
