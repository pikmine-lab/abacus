// Who may import whom, as architecture/graph.json declares it: the imports of
// every package and application, and the `dependencies` of their package.json.
//
// dependency-cruiser reads the imports. An import by package name is judged on
// that name rather than on the file it leads to: a package missing from a
// package.json, or a file its `exports` keeps closed, leads nowhere, and those
// are the imports to refuse.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cruise } from 'dependency-cruiser'
import { foldersOf, nothingToCheck, OUT_OF_SCOPE, readJson } from './files.mjs'

const GRAPH = 'architecture/graph.json'

const DRIVER = /^(postgres|pg)(\/|$)/
/** The door of packages/core to the database, which its layer alone would let an interface through. */
const CORE_DATABASE = /^(db(\/|$)|packages\/core\/src\/db\/)/

/** The activity stays in packages/core until the last step, after `reporting` has become a module. */
const LEGACY_KEPT = {
  // Empty for the package.json, which names the whole package.
  reporting: /^$|^(packages\/core\/src\/)?services\/activity/,
}

export async function checkGraph(root) {
  const graph = readJson(root, GRAPH)
  const packages = governedPackages(root, graph)
  const findings = checkShape(graph)

  const read = new Set()
  const seen = new Set()
  for (const { source, dependencies } of await importsOf(root, packages)) {
    const from = packages.find(({ folder }) => source.startsWith(`${folder}/`))
    if (!from || OUT_OF_SCOPE.test(source)) continue
    read.add(from.layer)
    for (const { module: specifier, resolved } of dependencies) {
      // A type and a value imported from the same place are two dependencies.
      if (seen.has(`${source} ${specifier}`)) continue
      seen.add(`${source} ${specifier}`)
      const refusal = judge(from, targetOf(specifier, resolved, packages, graph), graph)
      if (refusal) findings.push({ ...refusal, file: source })
    }
  }
  for (const layer of Object.keys(graph.layers))
    if (!read.has(layer)) findings.push(nothingToCheck(PLACES[layer] ?? `packages/${layer}`))

  for (const from of packages)
    for (const name of Object.keys(from.manifest.dependencies ?? {})) {
      // A dependency is on the whole package: what it exports is for the imports to respect.
      const to = { ...targetOf(name, name, packages, graph), exported: true }
      const refusal = judge(from, to, graph)
      if (refusal) findings.push({ ...refusal, file: `${from.folder}/package.json` })
    }
  return findings
}

const PLACES = { modules: 'packages', interfaces: 'apps' }

const layerOf = (name, { modules, layers }) =>
  name in modules ? 'modules' : name in layers ? name : undefined

/** The packages the graph speaks of. The others (demo data, use cases, test tools) import what they need. */
function governedPackages(root, graph) {
  const all = [
    ...foldersOf(root, 'packages').map((name) => ({
      name,
      folder: `packages/${name}`,
      layer: layerOf(name, graph),
    })),
    ...foldersOf(root, 'apps').map((name) => ({ name, folder: `apps/${name}`, layer: 'interfaces' })),
  ]
  return all
    .filter(({ layer }) => layer)
    .map((found) => {
      const path = `${found.folder}/package.json`
      return { ...found, manifest: existsSync(join(root, path)) ? readJson(root, path) : {} }
    })
}

async function importsOf(root, packages) {
  const { output } = await cruise(
    packages.map(({ folder }) => folder),
    {
      baseDir: root,
      // Without it, an import of types alone is gone before it is read.
      tsPreCompilationDeps: true,
      doNotFollow: { path: '(^|/)(node_modules|\\.next|coverage)(/|$)' },
      enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'node', 'default'] },
    },
  )
  return output.modules
}

/**
 * What an import leads to. `path` is what is imported inside the package: its
 * export when it is named by package, its file when it is reached by path.
 */
function targetOf(specifier, resolved, packages, graph) {
  const named = specifier.match(/^@abacus\/([^/]+)(?:\/(.+))?$/)
  // The alias of the web app (@/…) stays as it is written: only `../` takes it to another package.
  const reached = resolved.includes('node_modules/')
    ? null
    : resolved.match(/(?:^|\.\.\/)((?:packages|apps)\/([^/]+)\/.+)/)
  const name = named?.[1] ?? reached?.[2]
  if (!name) return { specifier }
  const found = packages.find((candidate) => candidate.name === name)
  const path = named ? (named[2] ?? '') : reached[1]
  return {
    specifier,
    name,
    path,
    // A module may be in the graph before it is written.
    layer: found?.layer ?? layerOf(name, graph),
    exported: Boolean(named) && isExported(found?.manifest, path),
  }
}

function isExported(manifest, path) {
  const wanted = path ? `./${path}` : '.'
  return Object.keys(manifest?.exports ?? {}).some((key) => {
    const [start, end] = key.split('*')
    return end === undefined ? key === wanted : wanted.startsWith(start) && wanted.endsWith(end)
  })
}

/** Why `from` may not import `to`, or nothing when it may. */
function judge(from, to, { modules, layers }) {
  const driver = DRIVER.test(to.specifier)
  if ((!to.name && !driver) || to.name === from.name) return
  const allowed = layers[from.layer]
  const uses = `uses ${to.specifier}`

  if (from.layer === 'interfaces') {
    if (driver || !allowed.includes(to.layer) || (to.layer === 'core' && CORE_DATABASE.test(to.path)))
      return {
        code: 'interface_bypasses_application',
        message: `${uses}. An interface reaches neither a module, nor the kernel, nor the database: call an entry of @abacus/application, and add it there when it is missing.`,
      }
  } else if (from.layer === 'application' && (driver || to.layer === 'kernel')) {
    return {
      code: 'logic_in_application',
      message: `${uses}. The application layer chains modules, it neither computes nor queries: move the calculation or the query to the module that owns it, and call that module. The types it passes along come from @abacus/platform.`,
    }
  } else if (driver) {
    return
  } else if (from.layer === 'modules' && to.layer === 'core') {
    if (LEGACY_KEPT[from.name]?.test(to.path)) return
    return {
      code: 'module_imports_legacy',
      message: `${uses}. A module never calls packages/core, which empties: write what it needs in the module that owns it. If a gesture needs both, @abacus/application calls the module, then packages/core.`,
    }
  } else if (from.layer === 'modules' && to.layer === 'modules') {
    if (!modules[from.name].includes(to.name))
      return {
        code: 'dependency_not_in_graph',
        message: `${uses}, but ${GRAPH} has no arrow from ${from.name} to ${to.name}. Do not copy the data or detour the call: let the entry of @abacus/application pass what ${to.name} returns, or propose another split. Only a human adds an arrow.`,
      }
  } else if (!allowed.includes(to.layer)) {
    return {
      code: 'dependency_not_in_graph',
      message: `${uses}, but ${GRAPH} lets ${from.name} import ${allowed.join(', ') || 'no package of the repository'} only. Move the code to the layer that may hold it. Only a human changes the graph.`,
    }
  }

  if (!to.exported)
    return {
      code: 'module_internal_imported',
      message: `${uses}, which packages/${to.name}/package.json does not export. Import it by its package name from what it exports, and if something is missing there, export it from its entry file.`,
    }
}

/** The graph itself: no cycle, and a ledger that stands alone. */
function checkShape({ modules, layers }) {
  const findings = [modules, layers].flatMap((arrows) => {
    const cycle = cycleIn(arrows)
    if (!cycle) return []
    return {
      code: 'graph_cycle',
      file: GRAPH,
      message: `${cycle.join(' → ')}. Remove one of these arrows: the entry of @abacus/application can pass what one returns to the other.`,
    }
  })
  if (modules.ledger?.length)
    findings.push({
      code: 'ledger_depends_on_domain',
      file: GRAPH,
      message: `ledger depends on ${modules.ledger.join(', ')}. Every other module stands on the ledger, which stands on none: move what needs ${modules.ledger.join(', ')} out of it.`,
    })
  return findings
}

function cycleIn(arrows) {
  const done = new Set()
  const visit = (name, path) => {
    if (path.includes(name)) return [...path.slice(path.indexOf(name)), name]
    if (done.has(name)) return
    for (const next of arrows[name] ?? []) {
      const cycle = visit(next, [...path, name])
      if (cycle) return cycle
    }
    done.add(name)
  }
  for (const name of Object.keys(arrows)) {
    const cycle = visit(name, [])
    if (cycle) return cycle
  }
}
