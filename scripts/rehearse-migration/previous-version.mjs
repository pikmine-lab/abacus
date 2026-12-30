// The version in service: its own code, with its own dependencies, in a folder
// of its own. It gives the figures before the migration, and its tests say
// whether it still works after it, as it has to while the new one is deployed.

import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { urlOf } from './local-postgres.mjs'
import { attempt, launch, run } from './processes.mjs'

export async function checkOut(root, commit, folder) {
  const archive = launch((own) =>
    spawn('git', ['archive', commit], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], ...own }),
  )
  await run('tar', ['-x', '-C', folder], { input: (stdin) => pipeline(archive.stdout, stdin) })
  await run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], { cwd: folder })
}

/**
 * The tests of packages/core of that version, on a database that is empty and
 * already migrated: they empty every table before each test.
 */
export async function testPrevious(folder, base, files) {
  const { code, stdout } = await attempt('pnpm', ['--filter', '@abacus/core', 'test', ...files], {
    cwd: folder,
    env: { ...process.env, TEST_DATABASE_URL: urlOf(base), NO_COLOR: '1', FORCE_COLOR: '0' },
  })
  const passed = Number(/^ℹ pass (\d+)$/m.exec(stdout)?.[1] ?? 0)
  const failed = [...new Set([...stdout.matchAll(/^✖ (.+) \([\d.]+ms\)$/gm)].map(([, name]) => name))]
  if (code !== 0 && failed.length === 0) failed.push('les tests ne se sont pas terminés')
  if (code === 0 && passed === 0) failed.push("aucun test n'a tourné")
  return { passed, failed }
}
