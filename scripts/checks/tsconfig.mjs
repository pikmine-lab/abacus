// Every TypeScript project of the repository is as strict as the base.
//
// A project extends tsconfig.base.json, and no strict option is off in what
// the compiler ends up with, whether the project says so itself or inherits it
// from another one. The projects of `looseTsconfigs` in architecture/legacy.json
// hold the code written before the four recent options, and may turn those off:
// nothing else.
//
// Every package and every application has a project of its own, but those of
// `withoutTsconfig`: without one, only the root project compiles it, and that
// one is loose.
//
// Refused: tsconfig_weakened.
//
// Usage: node scripts/checks/tsconfig.mjs   (checks the files git tracks)

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = 'tsconfig.base.json'
const RECENT = [
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
  'noFallthroughCasesInSwitch',
]
// What `strict` stands for (`tsc --help --all`): each can be turned off on its own under it.
const STRICT_FAMILY = [
  'noImplicitAny',
  'noImplicitThis',
  'strictBindCallApply',
  'strictBuiltinIteratorReturn',
  'strictFunctionTypes',
  'strictNullChecks',
  'strictPropertyInitialization',
  'useUnknownInCatchVariables',
]
const tsc = fileURLToPath(new URL('../../node_modules/typescript/bin/tsc', import.meta.url))

/** The options the compiler applies to a project, those it inherits included. */
function effectiveOptions(file) {
  const shown = execFileSync(process.execPath, [tsc, '--showConfig', '--project', file], { encoding: 'utf8' })
  return JSON.parse(shown).compilerOptions
}

/** A tsconfig is JSON with comments and trailing commas; strings are left alone. */
function parse(file) {
  const text = readFileSync(file, 'utf8')
    .replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? '')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string) => string ?? '')
  return JSON.parse(text)
}

function extendsBase(file) {
  return [parse(file).extends ?? []]
    .flat()
    .filter((parent) => parent.startsWith('.'))
    .map((parent) => posix.join(posix.dirname(file), parent))
    .some((parent) => parent === BASE || extendsBase(parent))
}

function weaknesses(file, loose) {
  const options = effectiveOptions(file)
  const required = loose ? ['strict'] : ['strict', ...RECENT]
  return [
    ...(file === BASE || extendsBase(file) ? [] : [`it does not extend ${BASE}`]),
    ...required.filter((option) => options[option] !== true).map((option) => `${option} is off`),
    ...STRICT_FAMILY.filter((option) => options[option] === false).map((option) => `${option} is off`),
  ]
}

const tracked = (...patterns) =>
  execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...patterns], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean)

const { looseTsconfigs, withoutTsconfig } = JSON.parse(readFileSync('architecture/legacy.json', 'utf8'))
const files = tracked('tsconfig*.json', '**/tsconfig*.json')
const uncovered = tracked(':(glob)packages/*/package.json', ':(glob)apps/*/package.json')
  .map((manifest) => posix.dirname(manifest))
  .filter((folder) => !files.includes(`${folder}/tsconfig.json`) && !withoutTsconfig.includes(folder))

if (!files.includes(BASE) || files.length < 2) {
  console.error(`tsconfig: ${BASE} or the projects that extend it are missing: nothing was checked.`)
  process.exitCode = 2
} else {
  const errors = [
    ...uncovered.map((folder) => `${folder}: it has no tsconfig.json of its own`),
    ...files.flatMap((file) =>
      weaknesses(file, looseTsconfigs.includes(file)).map((weakness) => `${file}: ${weakness}`),
    ),
  ]
  for (const error of errors) console.error(`tsconfig_weakened: ${error}`)
  if (errors.length) {
    console.error(`A project extends ${BASE} and leaves its strict options on: correct the code instead.`)
    process.exitCode = 1
  } else {
    console.log(`${files.length - 1} projects checked, ${looseTsconfigs.length} of them loose.`)
  }
}
