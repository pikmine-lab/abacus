// The commands a rehearsal runs. All of them are known here, so that an
// interruption ends them before what they were writing to is removed.

import { spawn } from 'node:child_process'
import { once } from 'node:events'

/**
 * A reason to stop that is written to be read: it quotes nothing of the backup.
 * The message of any other error may, so it is never shown. `refused` is set
 * when the reason is the delivery itself, not the rehearsal.
 */
export class Stop extends Error {
  constructor(message, { refused = false } = {}) {
    super(message)
    this.refused = refused
  }
}

const running = new Set()
let ended = false

/**
 * Starts a child in a group of its own, which `endAll` ends whole. A terminal
 * then sends its Ctrl+C to the rehearsal alone, and cleaning up is not raced
 * by children ending on their own.
 */
export function launch(start) {
  if (ended) throw new Stop('Interrompu.')
  const child = start({ detached: true })
  running.add(child)
  child.once('close', () => running.delete(child))
  child.once('error', () => running.delete(child))
  return child
}

export async function endAll() {
  ended = true
  await Promise.all(
    [...running].map(async (child) => {
      const closed = once(child, 'close').catch(() => {})
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // It has no group of its own, or has just ended.
        child.kill('SIGKILL')
      }
      await closed
    }),
  )
}

/** Runs a command to its end. `input`, when given, is piped into it. What it wrote comes back whatever its exit code. */
export async function attempt(command, args, { input, ...options } = {}) {
  const child = launch((own) =>
    spawn(command, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], ...own, ...options }),
  )
  const written = { stdout: '', stderr: '' }
  for (const stream of ['stdout', 'stderr'])
    child[stream].setEncoding('utf8').on('data', (text) => {
      written[stream] += text
    })
  const closed = once(child, 'close')
  // Its own failure says more than a pipe it closed early.
  const fed = input
    ? input(child.stdin).catch((error) => {
        child.stdin.destroy()
        return error
      })
    : undefined
  const [code] = await closed
  return { code, inputError: await fed, ...written }
}

/** The same, for a command that never sees the backup: when it fails, what it says is shown. */
export async function run(command, args, options) {
  const result = await attempt(command, args, options)
  if (result.code !== 0)
    throw new Stop(`${command} ${args[0]} a échoué : ${(result.stderr || result.stdout).trim()}`)
  return result
}

/**
 * An error, without its message: it may quote a row. The gaps a migration
 * reports are the exception, being written with identifiers alone.
 */
export function describe(error) {
  const code = /^\w+$/.exec(error.code ?? '')?.[0]
  const place = [error.schema_name, error.table_name, error.constraint_name].filter(Boolean).join('.')
  const gap = error.message?.startsWith('reconciliation_gap: ') ? error.message : undefined
  const at = /^ +at .*?((?:packages|scripts)\/[\w./-]+:\d+):\d+\)?$/m.exec(error.stack ?? '')?.[1]
  return [error.constructor?.name, code, place, gap, at].filter(Boolean).join(', ')
}
