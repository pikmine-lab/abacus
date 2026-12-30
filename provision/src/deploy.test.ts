import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  commands,
  type Dokploy,
  deployInTwoSteps,
  READY_MS,
  TIME_LIMIT_MS,
  unfinished,
  webIsReady,
} from './deploy.ts'
import type { Deployment } from './dokploy.ts'

const APP = 'compose-abacus'
const { mcp: MCP_ONLY, stack: WHOLE_STACK } = commands(APP)
const wanted = { sourceType: 'raw', composeFile: 'services: {}', env: 'IMAGE_TAG=sha-0000002' }
const previous = { sourceType: 'raw', composeFile: 'services: { web: {} }', env: 'IMAGE_TAG=sha-0000001' }

type Outcome = 'done' | 'error' | 'cancelled' | 'never ends' | 'never starts'

/**
 * Dokploy as 0.29.13 behaves: a queue of one, a deployment listed only once it
 * has started, and the configuration read at that moment, not when queued.
 */
class FakeDokploy implements Dokploy {
  now = 0
  config: Record<string, string> = { ...previous, command: '' }
  /** What each deployment of the provisioner started with. */
  ran: Record<string, string>[] = []
  rows: Deployment[] = []
  /** Reads that fail before the next one answers. */
  failingReads = 0
  /** Says which updates fail, from what they write. */
  refuses: (config: Record<string, string>) => boolean = () => false
  onRead = () => {}
  #queue: { title: string; description: string; outcome: Outcome }[] = []
  #running: { row: Deployment; outcome: Outcome; since: number } | undefined
  #outcomes: Outcome[]

  constructor(...outcomes: Outcome[]) {
    this.#outcomes = outcomes
  }

  /** A deployment started by someone else, running when the provisioner comes. */
  busyWith(title: string, outcome: Outcome) {
    this.#queue.push({ title, description: '', outcome })
    this.#advance()
  }

  async update({ composeId: _, ...config }: { composeId: string }) {
    if (this.refuses(config)) throw new Error('compose.update -> HTTP 502')
    Object.assign(this.config, config)
  }

  async deploy(o: { composeId: string; title: string; description: string }) {
    this.#queue.push({ ...o, outcome: this.#outcomes.shift() ?? 'done' })
  }

  async cleanQueues() {
    this.#queue = []
  }

  get queued() {
    return this.#queue.length
  }

  async deployments() {
    if (this.failingReads > 0) {
      this.failingReads--
      throw new Error('fetch failed')
    }
    this.#advance()
    this.onRead()
    return this.rows.map((row) => ({ ...row }))
  }

  clock = {
    now: () => this.now,
    sleep: async (ms: number) => {
      this.now += ms
    },
  }

  #advance() {
    const running = this.#running
    if (running && this.now - running.since >= 30_000 && running.outcome !== 'never ends') {
      running.row.status = running.outcome
      this.#running = undefined
    }
    if (this.#running || this.#queue[0]?.outcome === 'never starts') return
    const next = this.#queue.shift()
    if (!next) return
    const row = {
      deploymentId: `deployment-${this.rows.length + 1}`,
      title: next.title,
      description: next.description,
      status: 'running',
    }
    this.rows.unshift(row)
    if (next.description) this.ran.push({ ...this.config })
    this.#running = { row, outcome: next.outcome, since: this.now }
  }
}

const deploy = (dokploy: FakeDokploy) =>
  deployInTwoSteps({
    dokploy,
    composeId: 'abacus',
    appName: APP,
    previous,
    wanted,
    release: 'sha-0000002',
    clock: dokploy.clock,
    log: () => {},
  })

describe('a deployment in two steps', () => {
  it('replaces the web only once mcp has finished its migrations', async () => {
    const dokploy = new FakeDokploy()
    await deploy(dokploy)
    assert.deepEqual(dokploy.ran, [
      { ...wanted, command: MCP_ONLY },
      { ...wanted, command: WHOLE_STACK },
    ])
    assert.deepEqual(
      dokploy.rows.map((row) => row.status),
      ['done', 'done'],
    )
  })

  for (const outcome of ['error', 'cancelled'] as const) {
    it(`leaves the web alone and fails when the first step ends in "${outcome}"`, async () => {
      const dokploy = new FakeDokploy(outcome)
      await assert.rejects(deploy(dokploy), /step 1 of 2.*web in service was not replaced/s)
      assert.equal(dokploy.ran.length, 1)
      assert.equal(dokploy.config.command, WHOLE_STACK)
    })
  }

  it('fails when the second step fails', async () => {
    const dokploy = new FakeDokploy('done', 'error')
    await assert.rejects(deploy(dokploy), /step 2 of 2/)
  })

  it('leaves the web alone and fails when the first step outlasts its time', async () => {
    const dokploy = new FakeDokploy('never ends')
    await assert.rejects(deploy(dokploy), /still running/)
    assert.equal(dokploy.ran.length, 1)
    assert.ok(dokploy.now >= TIME_LIMIT_MS && dokploy.now < TIME_LIMIT_MS + 60_000)
  })

  it('withdraws a deployment that never started, so it does not run later', async () => {
    const dokploy = new FakeDokploy('never starts')
    await assert.rejects(deploy(dokploy), /never started/)
    assert.equal(dokploy.queued, 0)
    assert.deepEqual(dokploy.ran, [])
  })

  // The provisioner run again compares what Dokploy holds with what it wants:
  // left there, a release that was never deployed would read as up to date.
  it('puts the previous configuration back when the first step never started', async () => {
    const dokploy = new FakeDokploy('never starts')
    await assert.rejects(deploy(dokploy), /never started/)
    assert.deepEqual(dokploy.config, { ...previous, command: WHOLE_STACK })
  })

  it('keeps the new configuration when the second step never started', async () => {
    const dokploy = new FakeDokploy('done', 'never starts')
    await assert.rejects(deploy(dokploy), /step 2 of 2.*never started/)
    assert.deepEqual(dokploy.config, { ...wanted, command: WHOLE_STACK })
    assert.match(unfinished(dokploy.rows) ?? '', /between its two steps/)
  })

  it('tries again to put the whole command back when Dokploy does not answer', async () => {
    const dokploy = new FakeDokploy()
    let refusals = 3
    dokploy.refuses = (config) => config.command === WHOLE_STACK && refusals-- > 0
    await deploy(dokploy)
    assert.deepEqual(
      dokploy.ran.map((config) => config.command),
      [MCP_ONLY, WHOLE_STACK],
    )
  })

  it('says why the first step failed even when nothing can be put back', async () => {
    const dokploy = new FakeDokploy('never starts')
    dokploy.refuses = (config) => config.command === WHOLE_STACK
    await assert.rejects(deploy(dokploy), /never started/)
    // Not the command of the whole stack: the next run sees it and starts over.
    assert.equal(dokploy.config.command, MCP_ONLY)
  })

  // An earlier provisioner, run again to roll back, does not write the command:
  // it would update mcp alone, and report a success.
  it('has put the whole command back while the first step still runs', async () => {
    const dokploy = new FakeDokploy()
    const seen: string[] = []
    dokploy.onRead = () => {
      const [last] = dokploy.rows
      if (last?.title.includes('step 1 of 2') && last.status === 'running') {
        seen.push(dokploy.config.command ?? '')
      }
    }
    await deploy(dokploy)
    assert.equal(seen[0], MCP_ONLY)
    assert.ok(seen.length > 1)
    assert.deepEqual([...new Set(seen.slice(1))], [WHOLE_STACK])
  })

  it('takes over from a run stopped with the command limited to mcp', async () => {
    const dokploy = new FakeDokploy()
    dokploy.config.command = MCP_ONLY
    await deploy(dokploy)
    assert.equal(dokploy.ran.at(-1)?.command, WHOLE_STACK)
    assert.equal(dokploy.config.command, WHOLE_STACK)
  })

  for (const outcome of ['done', 'error'] as const) {
    it(`waits for its own deployment when that of another commit is running, then "${outcome}"`, async () => {
      const dokploy = new FakeDokploy()
      dokploy.busyWith('sha-0000001, step 1 of 2: mcp and its migrations', outcome)
      await deploy(dokploy)
      assert.deepEqual(
        dokploy.ran.map((config) => config.command),
        [MCP_ONLY, WHOLE_STACK],
      )
    })
  }

  it('does not take the success of another commit for its own', async () => {
    const dokploy = new FakeDokploy('error')
    dokploy.busyWith('sha-0000001, step 1 of 2: mcp and its migrations', 'done')
    await assert.rejects(deploy(dokploy), /step 1 of 2/)
  })

  it('survives a moment when Dokploy does not answer', async () => {
    const dokploy = new FakeDokploy()
    dokploy.failingReads = 3
    await deploy(dokploy)
    assert.equal(dokploy.ran.length, 2)
  })

  it('says why Dokploy never answered', async () => {
    const dokploy = new FakeDokploy()
    dokploy.failingReads = Number.POSITIVE_INFINITY
    await assert.rejects(deploy(dokploy), /fetch failed/)
  })
})

describe('the web once it is deployed', () => {
  /** Reads what the web answers in turn, the last answer for good. */
  async function read(...answers: (number | Error)[]) {
    let now = 0
    const lines: string[] = []
    const clock = {
      now: () => now,
      sleep: async (ms: number) => {
        now += ms
      },
    }
    const status = async () => {
      const answer = (answers.length > 1 ? answers.shift() : answers[0]) as number | Error
      if (answer instanceof Error) throw answer
      return answer
    }
    await webIsReady({ status, release: 'sha-0000002', clock, log: (line) => lines.push(line) })
    return { took: now, lines }
  }

  it('is waited for while it starts, then while it says it is not ready', async () => {
    const { took } = await read(new Error('fetch failed'), 404, 502, 503, 503, 200)
    assert.ok(took < READY_MS)
  })

  it('fails the deployment when it is still not ready in the end', async () => {
    await assert.rejects(read(503), /sha-0000002: the web answers HTTP 503.*mcp runs this release/s)
  })

  it('fails the deployment when it never answers', async () => {
    await assert.rejects(read(new Error('fetch failed')), /the web answers fetch failed/)
  })

  // Rolled back to a release from before the page, the web serves and has nothing to say.
  it('does not fail a release that has no such page', async () => {
    const { took, lines } = await read(404)
    assert.ok(took >= READY_MS)
    assert.match(lines.join(), /has no \/api\/health/)
  })
})

describe('the commands handed to Dokploy', () => {
  it('keep the project, the file and the options Dokploy uses by default', () => {
    const byDefault = `compose -p ${APP} -f docker-compose.yml up -d --build --remove-orphans`
    assert.equal(WHOLE_STACK, `${byDefault} --wait`)
  })

  it('stay clear of the characters Dokploy refuses', () => {
    for (const command of [MCP_ONLY, WHOLE_STACK]) assert.doesNotMatch(command, /[;&|`$(){}<>\n\\]/)
  })
})

describe('what an earlier deployment left to do', () => {
  const row = (title: string, status: string): Deployment => ({
    deploymentId: 'deployment-1',
    title,
    description: '',
    status,
  })
  const [first, second] = [
    'sha-0000001, step 1 of 2: mcp and its migrations',
    'sha-0000001, step 2 of 2: the whole stack',
  ]

  it('nothing after a second step that succeeded', () => {
    assert.equal(unfinished([row(second, 'done'), row(first, 'done')]), undefined)
  })

  it('nothing after a deployment of the whole stack from Dokploy itself', () => {
    assert.equal(unfinished([row('Manual deployment', 'done'), row(first, 'error')]), undefined)
  })

  it('the web when the run stopped between the two steps', () => {
    assert.match(unfinished([row(first, 'done')]) ?? '', /between its two steps/)
  })

  for (const status of ['error', 'cancelled', 'running']) {
    it(`everything when the last one is "${status}"`, () => {
      assert.match(unfinished([row(second, status), row(first, 'done')]) ?? '', new RegExp(status))
    })
  }

  it('everything when nothing was ever deployed', () => {
    assert.match(unfinished([]) ?? '', /never deployed/)
  })
})
