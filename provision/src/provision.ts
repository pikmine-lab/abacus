/**
 * Idempotent provisioner: reconciles Dokploy against src/specs.ts.
 *
 *   node provision/src/provision.ts --dry-run   # show the gap, change nothing
 *   node provision/src/provision.ts             # apply
 *
 * Inputs:
 *   DOKPLOY_URL, DOKPLOY_AUTH_TOKEN and the secrets declared in specs.ts:
 *     provision/.env locally, the vault in CI (vault.ts, through the job's OIDC
 *     token and INFISICAL_IDENTITY_ID);
 *   IMAGE_TAG: the immutable sha-… tag produced by the build job.
 *
 * Safe to re-run: every step reads the current state first and acts only on a
 * real difference, and a run stopped halfway is finished by the next. It waits
 * for the end of the deployment (deploy.ts) and fails with it, then for the web
 * to say it is ready, deployed by this run or by an earlier one. Nothing is ever
 * deleted. No value is ever printed.
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { commands, deployInTwoSteps, unfinished, webIsReady } from './deploy.ts'
import { type ComposeRef, compose, domains, findEnvironment, type Project, projects } from './dokploy.ts'
import { required } from './env.ts'
import { SPEC } from './specs.ts'
import { loadSecrets } from './vault.ts'

const ROOT = resolve(import.meta.dirname, '..', '..')
const DRY_RUN = process.argv.slice(2).includes('--dry-run')

let changes = 0
const created = (what: string) => {
  changes++
  console.log(`  + created   ${what}`)
}
const updated = (what: string, why: string) => {
  changes++
  console.log(`  ~ updated   ${what}  (${why})`)
}
const same = (what: string) => console.log(`  = unchanged ${what}`)
const planned = (what: string, action: string) => {
  changes++
  console.log(`  ! would ${action}: ${what}`)
}

const imageTag = required('IMAGE_TAG')
if (!/^sha-[0-9a-f]{7,}$/.test(imageTag)) {
  throw new Error(`IMAGE_TAG must be an immutable sha-… tag, got "${imageTag}"`)
}

async function ensureProject(): Promise<Project | null> {
  const existing = (await projects.all()).find((p) => p.name === SPEC.project)
  if (existing) {
    same(`project ${SPEC.project}`)
    return existing
  }
  if (DRY_RUN) {
    planned(`project ${SPEC.project}`, 'create')
    return null
  }
  await projects.create(SPEC.project, SPEC.projectDescription)
  created(`project ${SPEC.project}`)
  // Re-read: the create response does not carry the child collections.
  return (await projects.all()).find((p) => p.name === SPEC.project) ?? null
}

/** Returns true when something changed and the compose must (re)deploy. */
async function ensureDomains(composeId: string): Promise<boolean> {
  const existing = await domains.byComposeId(composeId)
  let changed = false
  for (const spec of SPEC.domains) {
    if (existing.some((d) => d.host === spec.host)) {
      same(`domain ${spec.host}`)
      continue
    }
    if (DRY_RUN) {
      planned(`domain ${spec.host}`, 'create with Let’s Encrypt')
      changed = true
      continue
    }
    await domains.create({
      host: spec.host,
      port: spec.port,
      https: true,
      certificateType: 'letsencrypt',
      domainType: 'compose',
      composeId,
      serviceName: spec.serviceName,
    })
    created(`domain ${spec.host} -> ${spec.serviceName}:${spec.port}`)
    changed = true
  }
  return changed
}

async function ensureCompose(refs: ComposeRef[], environmentId: string, secrets: Map<string, string>) {
  const wanted = {
    sourceType: 'raw',
    // Normalised to LF so a CRLF checkout never reads as drift.
    composeFile: readFileSync(join(ROOT, SPEC.composeFile), 'utf8').replace(/\r\n/g, '\n'),
    env: [
      `IMAGE_TAG=${imageTag}`,
      ...Object.entries(SPEC.env).map(([k, v]) => `${k}=${v}`),
      ...SPEC.secrets.filter((x) => x.for !== 'ci').map((x) => `${x.name}=${secrets.get(x.name)}`),
    ].join('\n'),
  }

  let ref = refs.find((c) => c.name === SPEC.service)

  if (!ref) {
    if (DRY_RUN) return planned(`compose ${SPEC.service}`, `create, upload and deploy (${imageTag})`)
    ref = await compose.create({
      name: SPEC.service,
      description: SPEC.serviceDescription,
      environmentId,
      // Not "stack": swarm mode ignores depends_on and reworks published ports.
      composeType: 'docker-compose',
    })
    created(`compose ${SPEC.service}`)
  }

  const { composeId } = ref
  const current = await compose.one(composeId)
  // Compare as sets of lines: Dokploy may reorder.
  const norm = (s: string) =>
    s
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .sort()
      .join('\n')

  const status = ref.composeStatus ?? ''
  const leftover = unfinished(await compose.deployments(composeId))
  const why = [
    current.composeFile.trim() !== wanted.composeFile.trim() && 'compose file',
    norm(current.env ?? '') !== norm(wanted.env) && `environment (${imageTag})`,
    current.sourceType !== wanted.sourceType && 'sourceType',
    current.command !== commands(current.appName).stack && 'command',
    // Domains changed -> Traefik config is only regenerated at deploy time.
    (await ensureDomains(composeId)) && 'domains',
    leftover,
    // Stopped from Dokploy, which leaves no deployment behind.
    !['done', 'running'].includes(status) && `status "${status || 'unknown'}"`,
  ]
    .filter(Boolean)
    .join(' + ')

  if (!why) return same(`compose ${SPEC.service} (${status}, ${imageTag})`)
  if (DRY_RUN) return planned(`compose ${SPEC.service}`, `deploy in two steps: ${why}`)

  console.log(`  > deploying compose ${SPEC.service} in two steps: ${why}`)
  await deployInTwoSteps({
    dokploy: compose,
    composeId,
    appName: current.appName,
    previous: { sourceType: current.sourceType, composeFile: current.composeFile, env: current.env ?? '' },
    wanted,
    release: imageTag,
  })
  updated(`compose ${SPEC.service}`, `${imageTag} deployed`)
}

const secrets = await loadSecrets()

console.log(DRY_RUN ? 'Plan (nothing will be changed)' : 'Provisioning')
console.log(`\n${SPEC.project}`)

const project = await ensureProject()
if (project) {
  const env = findEnvironment(project)
  await ensureCompose(env.compose ?? [], env.environmentId, secrets)
  if (!DRY_RUN)
    await webIsReady({
      release: imageTag,
      status: async () => {
        const page = new URL('/api/health', SPEC.env.PUBLIC_URL)
        return (await fetch(page, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })).status
      },
    })
} else {
  planned(`compose ${SPEC.service}`, 'create')
}

console.log(
  changes === 0
    ? '\nDeployment matches the spec.'
    : DRY_RUN
      ? `\n${changes} difference(s). Run without --dry-run to apply.`
      : `\n${changes} change(s) applied.`,
)
