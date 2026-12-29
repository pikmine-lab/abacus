/**
 * Deploys the stack in two steps: mcp first, which applies the migrations
 * before it answers, then the whole stack. The web in service is replaced only
 * once the first step has succeeded.
 *
 * One deployment cannot do it: Compose removes the old web before it waits for
 * mcp, whatever `depends_on` says. The first step names mcp alone, so neither a
 * web that does not start nor a new variable for the web weighs on it.
 *
 * How Dokploy 0.29.13 behaves, read in its source:
 *   - `compose.deploy` only queues. The deployment is listed once it starts,
 *     "running", then ends "done", "error", or "cancelled" when Dokploy itself
 *     restarted.
 *   - The file, the environment and the command are read when the deployment
 *     starts, just before it is listed: until then, changing them changes what
 *     is deployed; after, it does not.
 *   - A `command` replaces everything Dokploy passes to `docker`, for every
 *     deployment that follows, those started from its interface included.
 */
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Deployment } from './dokploy.ts'

/**
 * What one step may take, its time in the queue included. More than the
 * healthcheck of mcp needs to give up (deploy/docker-compose.yml), and twice
 * this stays within the time limit of the CI job.
 */
export const TIME_LIMIT_MS = 9 * 60_000
const POLL_MS = 5_000

const FIRST_STEP = 'step 1 of 2: mcp and its migrations'
const SECOND_STEP = 'step 2 of 2: the whole stack'

export type Configuration = { sourceType: string; composeFile: string; env: string }

/** What the two steps need from Dokploy (dokploy.ts). */
export type Dokploy = {
  update(o: { composeId: string; command: string } & Partial<Configuration>): Promise<unknown>
  deploy(o: { composeId: string; title: string; description: string }): Promise<unknown>
  /** Withdraws the deployments of this service that have not started. */
  cleanQueues(composeId: string): Promise<unknown>
  /** Latest first. */
  deployments(composeId: string): Promise<Deployment[]>
}

/** Dokploy's own command line, waiting for the containers, and for the first step limited to mcp. */
export function commands(appName: string): { mcp: string; stack: string } {
  const up = `compose -p ${appName} -f docker-compose.yml up -d --build`
  return { mcp: `${up} --wait --no-deps mcp`, stack: `${up} --remove-orphans --wait` }
}

/** What the last deployment left undone, if anything. */
export function unfinished([last]: Deployment[]): string | undefined {
  if (!last) return 'never deployed'
  if (last.status !== 'done') return `last deployment is "${last.status}"`
  if (last.title.endsWith(FIRST_STEP)) return 'last deployment stopped between its two steps'
}

export async function deployInTwoSteps(o: {
  dokploy: Dokploy
  composeId: string
  appName: string
  wanted: Configuration
  /** Names the deployments in Dokploy: the image tag. */
  release: string
  log?: (line: string) => void
  clock?: { now(): number; sleep(ms: number): Promise<unknown> }
}): Promise<void> {
  const { dokploy, composeId, wanted, log = console.log, clock = { now: () => performance.now(), sleep } } = o
  const command = commands(o.appName)

  async function run(step: string, stepCommand: string): Promise<void> {
    const title = `${o.release}, ${step}`
    // Tells this deployment from any other, one of the same release included.
    const description = `Provisioner run ${randomUUID()}`
    const deadline = clock.now() + TIME_LIMIT_MS

    /** Reads this deployment until it is as expected. */
    async function until(expected: (d: Deployment) => boolean, late: string): Promise<Deployment> {
      let unanswered = ''
      while (true) {
        try {
          const found = (await dokploy.deployments(composeId)).find((d) => d.description === description)
          unanswered = ''
          if (found && expected(found)) return found
        } catch (error) {
          // Dokploy may be restarting: only the deadline makes it a failure.
          unanswered = `, last answer: ${error instanceof Error ? error.message : error}`
        }
        if (clock.now() >= deadline) throw new Error(`${late}${unanswered}`)
        await clock.sleep(POLL_MS)
      }
    }

    await dokploy.update({ composeId, ...wanted, command: stepCommand })
    try {
      await dokploy.deploy({ composeId, title, description })
      await until(() => true, 'never started')
    } catch (error) {
      // Left in the queue, it would run on its own later, with the command below.
      await dokploy.cleanQueues(composeId).catch(() => {})
      throw error
    } finally {
      // Dokploy has read the command. It goes back at once: a provisioner from
      // before the two steps, run again to roll back, does not write it.
      if (stepCommand !== command.stack) await dokploy.update({ composeId, command: command.stack })
    }

    const ended = await until(
      (d) => d.status !== 'running',
      `still running after ${TIME_LIMIT_MS / 60_000} min`,
    )
    if (ended.status !== 'done') throw new Error(`ended in "${ended.status}"`)
    log(`    done      ${title}`)
  }

  const failed = (step: string, state: string) => (error: unknown) => {
    const reason = error instanceof Error ? error.message : error
    throw new Error(`${o.release}, ${step}: ${reason}. ${state} Its log is in Dokploy.`)
  }
  await run(FIRST_STEP, command.mcp).catch(failed(FIRST_STEP, 'The web in service was not replaced.'))
  await run(SECOND_STEP, command.stack).catch(
    failed(
      SECOND_STEP,
      'mcp runs this release and the migrations are applied, the web may not have followed.',
    ),
  )
}
