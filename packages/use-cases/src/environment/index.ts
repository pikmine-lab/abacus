import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  appendFileSync,
  cpSync,
  globSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { packageDatabaseUrl, prepareTestDatabase } from '@abacus/test-harness/database'
import { globalSetup as startMarket, globalTeardown as stopMarket } from '@abacus/test-harness/market'

/**
 * The one configuration every driver reads: the servers the suite started,
 * the day it plays on, and how long a gesture may take. No driver has a
 * configuration of its own.
 *
 * The global setup builds the web app, then serves it and the MCP server on
 * local ports, against this package's test database and the local market,
 * with the network cut and the clock on SUITE_DAY in every process. The test
 * files reach them through the environment they inherit. What the two servers
 * write is kept, and searched at the end for what the cases entered.
 */

/** The day the whole suite plays on, so no result depends on when it runs. */
export const SUITE_DAY = '2026-06-15'

/**
 * The time zone of the instance, for whoever settled none. On the clock of the
 * browser the web driver opens (Europe/Paris), under another name: a case then
 * tells which of the two it reads.
 */
const INSTANCE_TIME_ZONE = 'Europe/Berlin'

export interface Environment {
  webUrl: string
  mcpUrl: string
  today: string
  /** The longest a single gesture may take before the driver gives up. */
  timeoutMs: number
}

export function environment(): Environment {
  const webUrl = process.env.ABACUS_CASES_WEB_URL
  const mcpUrl = process.env.ABACUS_CASES_MCP_URL
  if (!webUrl || !mcpUrl)
    throw new Error('The use case servers are not running: run the suite through its test script')
  return { webUrl, mcpUrl, today: SUITE_DAY, timeoutMs: 15_000 }
}

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const web = `${root}apps/web/`
const servers: ChildProcess[] = []
/** Where the output of a server is kept, in the folder of the run. */
const LOG = /^(.+)\.log$/

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function waitFor(url: string, server: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`${url}: the server exited with ${server.exitCode}`)
    const ready = await fetch(url).then(
      (response) => response.ok,
      () => false,
    )
    if (ready) return
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`${url}: the server was not ready within a minute`)
}

/** Starts a server and keeps all it writes; its errors are shown as they come, too. */
function serve(name: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const server = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const log = `${process.env.ABACUS_CASES_EXERCISED}/${name}.log`
  writeFileSync(log, '')
  server.stdout.on('data', (chunk) => appendFileSync(log, chunk))
  server.stderr.on('data', (chunk) => {
    appendFileSync(log, chunk)
    process.stderr.write(chunk)
  })
  servers.push(server)
  return server
}

/** Stops a server, and waits for its last words. */
async function stop(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return
  const closed = once(server, 'close')
  server.kill('SIGTERM')
  const late = setTimeout(() => server.kill('SIGKILL'), 5_000)
  await closed
  clearTimeout(late)
}

/**
 * Each run serves the MCP on a port of its own, so a resource of its own, which
 * the auth server links every pre-registered client to. Kept from run to run
 * in the suite's database, those links pile up, and past a hundred the auth
 * server no longer reads the current one. Dropped before the servers start;
 * they link the current address again as they come up.
 */
async function forgetFormerServers(databaseUrl: string): Promise<void> {
  const postgres = createRequire(`${root}packages/platform/package.json`)('postgres')
  const sql = postgres(databaseUrl, { onnotice: () => {} })
  try {
    await sql`delete from auth_oauth_client_resource`
    await sql`delete from auth_oauth_resource`
  } finally {
    await sql.end()
  }
}

async function startServers(env: NodeJS.ProcessEnv, webPort: number, mcpPort: number): Promise<void> {
  const webServer = serve('web', [`${web}.next/standalone/apps/web/server.js`], {
    ...env,
    PORT: String(webPort),
    HOSTNAME: '127.0.0.1',
  })
  const mcpServer = serve('mcp', [`${root}apps/mcp/src/main.ts`], { ...env, PORT: String(mcpPort) })
  // The address the deployment reads: ready once the server has done its work of a start.
  await waitFor(`http://127.0.0.1:${webPort}/api/health`, webServer)
  await waitFor(`http://127.0.0.1:${mcpPort}/.well-known/oauth-protected-resource`, mcpServer)
}

/**
 * What the build and the servers of the suite run with: its database and
 * addresses, and, in every process, the network cut and the clock on SUITE_DAY.
 */
export function serverEnvironment(at: {
  databaseUrl: string
  webUrl: string
  mcpUrl: string
}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DATABASE_URL: at.databaseUrl,
    // Fixed, not drawn per run: the signing keys stay in the suite's database,
    // encrypted with it. A test value, guarding nothing but test users.
    BETTER_AUTH_SECRET: 'abacus-use-case-suite-only-secret-not-for-anything-else',
    PUBLIC_URL: at.webUrl,
    MCP_URL: at.mcpUrl,
    ABACUS_TEST_TODAY: SUITE_DAY,
    DEFAULT_TIME_ZONE: INSTANCE_TIME_ZONE,
    NODE_OPTIONS: `--import=${import.meta.resolve('@abacus/test-harness/preload')}`,
  }
}

export async function globalSetup(): Promise<void> {
  const base = process.env.TEST_DATABASE_URL
  if (!base) throw new Error('TEST_DATABASE_URL is not set: run `nr db:test:env` to write .env.test')
  const databaseUrl = packageDatabaseUrl(base, '@abacus/use-cases')
  await prepareTestDatabase(databaseUrl)
  await forgetFormerServers(databaseUrl)
  await startMarket()

  const [webPort, mcpPort] = [await freePort(), await freePort()]
  const webUrl = `http://127.0.0.1:${webPort}`
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`
  const env = serverEnvironment({ databaseUrl, webUrl, mcpUrl })

  // ABACUS_CASES_REUSE_BUILD=1 serves the last build, to go faster while writing
  // a case whose app code did not change; the suite in CI always builds.
  if (process.env.ABACUS_CASES_REUSE_BUILD !== '1')
    execFileSync('pnpm', ['--filter', '@abacus/web', 'build'], {
      cwd: root,
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
  // Completed as the image completes it (apps/web/Dockerfile): the static assets
  // beside the server, and the esm/ entries of @swc/helpers the tracer leaves out.
  cpSync(`${web}.next/static`, `${web}.next/standalone/apps/web/.next/static`, { recursive: true })
  for (const helpers of globSync('node_modules/.pnpm/@swc+helpers@*/node_modules/@swc/helpers', {
    cwd: root,
  }))
    cpSync(`${root}${helpers}/esm`, `${web}.next/standalone/${helpers}/esm`, { recursive: true })

  // Where each driver notes what it really called, and each server what it
  // writes: read back at the end, which takes the folder away.
  process.env.ABACUS_CASES_EXERCISED = mkdtempSync(`${tmpdir()}/abacus-cases-`)
  try {
    await startServers(env, webPort, mcpPort)
  } catch (error) {
    await globalTeardown()
    throw error
  }

  process.env.ABACUS_CASES_WEB_URL = webUrl
  process.env.ABACUS_CASES_MCP_URL = mcpUrl
  process.env.DATABASE_URL = databaseUrl
  process.env.PUBLIC_URL = webUrl
  process.env.MCP_URL = mcpUrl
  // The preparation driver asks the auth server with a case user's session, which this secret signs.
  process.env.BETTER_AUTH_SECRET = env.BETTER_AUTH_SECRET
  process.env.ABACUS_TEST_TODAY = SUITE_DAY
  process.env.DEFAULT_TIME_ZONE = env.DEFAULT_TIME_ZONE
}

export async function globalTeardown(): Promise<void> {
  await Promise.all(servers.map(stop))
  await stopMarket()
  // Only a full run can say what no case covers: the package's test script
  // asks for it, a run narrowed to some cases or some drivers does not.
  const full = process.env.ABACUS_CASES_COVERAGE === '1'
  const folder = process.env.ABACUS_CASES_EXERCISED as string
  try {
    const problems = [...(await checkLogs(folder, full)), ...(full ? await checkCoverage(folder) : [])]
    for (const problem of problems) console.error(problem)
    if (problems.length) process.exitCode = 1
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** What the servers wrote that a person entered. A narrowed run may have played no case that says. */
async function checkLogs(folder: string, full: boolean): Promise<string[]> {
  const { logProblems, tracedValues } = await import('../guards/logs.ts')
  const entered = await tracedValues(folder)
  if (!full && !entered.length) return []
  const outputs = readdirSync(folder).flatMap((file) => {
    const name = LOG.exec(file)?.[1]
    return name ? [[name, readFileSync(`${folder}/${file}`, 'utf8')]] : []
  })
  return logProblems(Object.fromEntries(outputs), entered)
}

/** The gestures and informations of the inventory that no case exercised. */
async function checkCoverage(folder: string): Promise<string[]> {
  const { coverageProblems } = await import('../guards/inventory.ts')
  const { realInterfaces } = await import('../guards/real-interfaces.ts')
  const { gestures, informations } = await import('../inventory/index.ts')
  const exercised = readdirSync(folder)
    .filter((file) => file.endsWith('.jsonl'))
    .flatMap((file) =>
      readFileSync(`${folder}/${file}`, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    )
  const problems = coverageProblems({ gestures, informations }, await realInterfaces(), exercised)
  if (problems.length)
    problems.push(`${problems.length} gestures or informations of the inventory are exercised by no case.`)
  return problems
}
