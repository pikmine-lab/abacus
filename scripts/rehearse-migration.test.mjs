import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { connect, localServer } from './rehearse-migration/local-postgres.mjs'
import { checkOut } from './rehearse-migration/previous-version.mjs'
import { run } from './rehearse-migration/processes.mjs'

/**
 * The version the branch is rehearsed over: a commit of `main`, so that CI can
 * reach it. It moves with what `read.mjs` calls in each version.
 */
const BEFORE = 'f0caedc36fe6d3f2039dee96ee1def9c637f6747'
/** One quick test file of that version, in place of the forty the real run plays. */
const PREVIOUS_TESTS = 'test/referential.test.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const SCRIPT = 'scripts/rehearse-migration.sh'
const suffix = randomBytes(4).toString('hex')
const seeded = `abacus_test_rehearse_migration_${suffix}`
const role = `abacus_rehearse_migration_${suffix}`
const work = mkdtempSync(join(tmpdir(), 'rehearse-migration-test-'))
const backup = join(work, 'backup.sql.gz')

let server
let admin
/** What the seeded person entered: every name, and every amount. */
let names
let amounts
/** How many purchases the demo of that version paid out of order: a stove, once it holds one. */
let disordered

const psql = (database, ...statements) =>
  run('docker', [
    ...['exec', server, 'psql', '-U', 'abacus', '-d', database, '-qv', 'ON_ERROR_STOP=1'],
    ...statements.flatMap((statement) => ['-c', statement]),
  ])

/** The file Dokploy leaves: a custom-format dump, compressed. */
async function dump(database, file) {
  const args = ['exec', server, 'pg_dump', '-U', 'abacus', '-Fc', database]
  const { stdout } = await promisify(execFile)('docker', args, { encoding: 'buffer', maxBuffer: 2 ** 26 })
  writeFileSync(file, gzipSync(stdout))
}

/** A backup of the demo after `statements`, which are undone in the seeded database. */
async function backupWith(name, ...statements) {
  const [database, file] = [`${seeded}_${name}`, join(work, `${name}.sql.gz`)]
  await admin.unsafe(`create database ${database} template ${seeded}`)
  try {
    await psql(database, ...statements)
    await dump(database, file)
  } finally {
    await admin.unsafe(`drop database ${database} with (force)`)
  }
  return file
}

/** This version of the repository, with one more migration, which may do nothing. */
function branchWith(name, sql = '') {
  const copy = join(work, name)
  mkdirSync(copy)
  for (const folder of ['migrations', 'packages', 'scripts'])
    cpSync(join(root, folder), join(copy, folder), { recursive: true, verbatimSymlinks: true })
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'))
  writeFileSync(join(copy, 'migrations', '9999_defect.sql'), sql)
  return copy
}

// Left in place, it makes the test runner the script starts skip every test.
const { NODE_TEST_CONTEXT: _, ...inherited } = process.env

const start = (file, { from = root, over = BEFORE, env = {} } = {}) =>
  spawn(join(from, SCRIPT), ['--before', over, '--tests', PREVIOUS_TESTS, file], {
    cwd: root,
    // A group of its own, as a terminal gives a command: a signal reaches all of it.
    detached: true,
    env: { ...inherited, GIT_DIR: gitDir, ...env },
  })

let gitDir
const outputs = []

async function finished(child) {
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (text) => {
      output += text
    })
  const [code] = await once(child, 'close')
  outputs.push(output)
  return { code, output, last: output.trimEnd().split('\n').at(-1) }
}

const rehearse = (file, options) => finished(start(file, options))

/** What a rehearsal may leave: its databases and its folder. */
async function leftovers() {
  const rows =
    await admin`select datname from pg_database where datname ~ '^abacus(_test)?_rehearsal_[0-9]{8}_'`
  const folders = readdirSync(tmpdir()).filter((name) => /^abacus-rehearsal-\d{8}_/.test(name))
  return [...rows.map(({ datname }) => datname), ...folders]
}

before(async () => {
  server = await localServer()
  admin = connect('postgres')
  gitDir = (await run('git', ['rev-parse', '--absolute-git-dir'], { cwd: root })).stdout.trim()

  const previous = join(work, 'previous')
  mkdirSync(previous)
  await checkOut(root, BEFORE, previous)
  await admin.unsafe(`create database ${seeded} template template0`)
  await psql(seeded, ...['vector', 'pg_trgm', 'unaccent'].map((name) => `create extension ${name}`))
  const env = {
    ...process.env,
    DATABASE_URL: `postgresql://abacus:abacus@127.0.0.1:5544/${seeded}`,
    PUBLIC_URL: 'http://127.0.0.1:43180',
    MCP_URL: 'http://127.0.0.1:43180/mcp',
    BETTER_AUTH_SECRET: randomBytes(24).toString('hex'),
  }
  for (const file of ['packages/platform/src/migrate.ts', 'packages/data-seed/src/main.ts'])
    await run(process.execPath, [join(previous, file)], { env })

  // An account opened ahead of today, which the demo has not and which the
  // window of the curve stretches to, the prices a source would have given, and
  // what a production database carries: an owner and a reader this server knows not.
  await psql(
    seeded,
    `insert into market.instrument_price (instrument_id, quoted_on, price)
     select i.id, d::date, 7.13 + 0.01 * (row_number() over (partition by i.id order by d) % 50)
     from market.instrument i, generate_series(current_date - 400, current_date - 1, interval '1 day') d
     where i.kind <> 'currency'`,
    `insert into market.instrument_quote (instrument_id, price, currency, quoted_at)
     select id, 7.77, 'EUR', now() from market.instrument where kind <> 'currency'`,
    `insert into ledger.account (user_id, name, behavior, opening_balance, opened_on)
     select id, 'Livret à venir', 'savings', 4321.09, current_date + 40 from auth_user`,
    `create role ${role}`,
    `alter table ledger.category owner to ${role}`,
    `grant select on ledger.movement to ${role}`,
  )
  await dump(seeded, backup)
  await psql(seeded, `reassign owned by ${role} to abacus`, `drop owned by ${role}`, `drop role ${role}`)

  const sql = connect(seeded)
  const texts = `
    select name from ledger.account union select institution from ledger.account
    union select name from ledger.actor union select note from ledger.actor
    union select alias from ledger.actor_alias
    union select name from ledger.category union select group_label from ledger.category
    union select name from ledger.card union select note from ledger.movement
    union select note from ledger.balance_check union select label from commitments.commitment
    union select name from activity union select name from asset union select reference from invoice
    union select name from market.instrument union select note from investment_operation
    union select name from auth_user union select email from auth_user`
  names = (await sql.unsafe(texts)).map(({ name }) => name).filter(Boolean)
  const numbers = await sql`
    select format('select %I::text as amount from %I.%I where %I is not null',
                  column_name, table_schema, table_name, column_name) as query
    from information_schema.columns
    where data_type = 'numeric' and table_schema not in ('pg_catalog', 'information_schema')
      and table_name in (select tablename from pg_tables)`
  amounts = (await sql.unsafe(numbers.map(({ query }) => query).join(' union '))).map(({ amount }) => amount)
  await sql.end()
  assert.ok(names.length > 50 && amounts.length > 100, 'the demo entered something to look for')
  disordered = names.includes('Poêle à bois') ? 1 : 0
})

after(async () => {
  await admin.unsafe(`drop database if exists ${seeded} with (force)`)
  await admin.unsafe(`drop role if exists ${role}`)
  await admin.end()
  rmSync(work, { recursive: true, force: true })
})

/** Nothing the person entered shows: neither a name, nor an amount, nor anything written like one. */
function assertSaysNothing(output) {
  const said = output.toLowerCase()
  for (const name of names) assert.ok(!said.includes(name.toLowerCase()), `the output says "${name}"`)
  for (const amount of amounts)
    for (const written of [amount, amount.replace('.', ',')])
      if (written.length > 3) assert.ok(!output.includes(written), `the output says ${written}`)
  assert.doesNotMatch(output, /\d[.,]\d{2}(?!\d)/)
}

test('a run killed outright leaves its database, and the next one takes away that and nothing else', async () => {
  const neighbour = `abacus_rehearsal_${suffix}`
  await admin.unsafe(`create database ${neighbour}`)
  try {
    const killed = start(backup)
    const end = finished(killed)
    await saying(killed, 'Sauvegarde restaurée')
    process.kill(-killed.pid, 'SIGKILL')
    await end
    const left = await leftovers()
    assert.ok(left.some((name) => name.startsWith('abacus_rehearsal_')))
    assert.ok(left.some((name) => name.startsWith('abacus-rehearsal-')))

    const { code, output, last } = await rehearse(backup)
    assert.equal(code, 0, output)
    assert.match(output, /^Restes d'un lancement interrompu supprimés\.$/m)
    assert.equal(last, 'Verdict : la livraison peut partir.')
    assert.deepEqual(await leftovers(), [])
    const [kept] = await admin`select 1 from pg_database where datname = ${neighbour}`
    assert.ok(kept, 'a database this script did not make was dropped')
  } finally {
    await admin.unsafe(`drop database ${neighbour}`)
  }
})

/** Resolves once the run has printed this. */
function saying(child, text) {
  return new Promise((resolve, reject) => {
    let said = ''
    child.stdout.on('data', (part) => {
      said += part
      if (said.includes(text)) resolve()
    })
    child.once('close', () => reject(new Error(`ended before saying "${text}": ${said}`)))
  })
}

/** What a rehearsal says of the migrations since the version it goes over. */
const MIGRATION = 'Migration : 0040_recoveries\\.sql(, \\d{4}_\\w+\\.sql)*, en \\d+ ms\\.'

/** A line of the report under a check that finds nothing: that many purchases paid out of order, or their months. */
const OUT_OF_ORDER = ' {2}à part, achat payé dans un autre ordre que son contrat'
const PURCHASE = ' {4}engagement [0-9a-f-]{36}, \\d mouvements, utilisateur \\w+'
const MONTH = ' {4}\\d{4}-\\d{2} \\((cash|accrual)\\), utilisateur \\w+'
const purchasesApart = (many) =>
  many ? [`${OUT_OF_ORDER} : ${many} achats?`, ...Array(many).fill(PURCHASE)] : []
const monthsApart = (many) => (many ? [`${OUT_OF_ORDER} : \\d+ mois(\\n${MONTH})+`] : [])

test('the demo goes through, a second run beside it: everything is identical, nothing else is said', async () => {
  const child = start(backup)
  const end = finished(child)
  await saying(child, 'Sauvegarde restaurée')
  const beside = await rehearse(backup)
  assert.equal(beside.code, 0, beside.output)
  assert.doesNotMatch(beside.output, /interrompu/)
  const { code, output } = await end
  assert.equal(code, 0, output)
  assert.match(
    output,
    new RegExp(
      `^${[
        `Avant : ${BEFORE.slice(0, 7)}\\. Après : [0-9a-f]+( et ce qui n'est pas commité)?\\.`,
        'Sauvegarde restaurée\\.',
        MIGRATION,
        '',
        'Soldes du jour : identique',
        'Courbe des soldes : identique',
        'Totaux mensuels : identique',
        ...monthsApart(disordered),
        'Échéances en attente : identique',
        'Coût mensuel : identique',
        'Attendu en retour : identique',
        'Avancement des financements : identique',
        'Réserves et couvertures : identique',
        'Ce que disent les listes : identique',
        'Paiements : identique',
        'Net par mouvement : identique',
        ...purchasesApart(disordered),
        'Créances : identique',
        'Remboursements : identique',
        'Réserves : identique',
        'Actifs : identique',
        'Positions : identique',
        'Comptes de placement : identique',
        'Opérations : identique',
        'Valeur par jour : identique',
        'Liens : identique',
        'Autres valeurs enregistrées : identique',
        'Valeurs que les nouvelles bornes refusent : aucune',
        'Tests de la version en service sur la base migrée \\(test/referential\\.test\\.ts seulement\\) : \\d+ réussis',
        '',
        'Durée totale : \\d+ s\\. Le fichier de sauvegarde est toujours là : à supprimer\\.',
        'Verdict : la livraison peut partir\\.',
      ].join('\n')}\n$`,
    ),
  )
})

test('the demo goes through over this very version too: nothing to migrate, and both read by the entries', async () => {
  const { code, output } = await rehearse(backup, { over: 'HEAD' })
  assert.equal(code, 0, output)
  assert.match(output, /^Plus ancienne que la version en service : 0040_recoveries\.sql.* d'abord\.$/m)
  assert.match(output, /^Migration : aucune, cette branche n'en ajoute pas\.$/m)
  for (const title of ['Totaux mensuels', 'Net par mouvement', 'Créances', 'Remboursements', 'Réserves'])
    assert.match(output, new RegExp(`^${title} : identique\\n(?! )`, 'm'))
})

const REFUSED = /^Verdict : la livraison ne doit pas partir/

test('a cent more on one movement stops the delivery', async () => {
  const from = branchWith(
    'cent',
    `update ledger.movement set amount = amount + 0.01
     where id = (select id from ledger.movement where kind = 'expense' and card_id is null and not ghost
                   and happened_on < current_date order by happened_on, id limit 1);`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Soldes du jour : 1 écart\n {2}compte [0-9a-f-]{36}, utilisateur \w+$/m)
  assert.match(output, /^Courbe des soldes : 1 écart$/m)
  assert.match(output, /^Totaux mensuels : 2 écarts$/m)
  assert.match(output, /^Autres valeurs enregistrées : 1 écart\n {2}movement [0-9a-f-]{36}$/m)
})

test('a monthly cost a cent off is counted apart, two cents off stops the delivery', async () => {
  const from = branchWith(
    'cost',
    `with monthly as (
       select id, row_number() over (order by id) as n from commitments.commitment
       where kind = 'subscription' and period_unit = 'month' and period_count = 1
         and currency = 'EUR' and cancelled_on is null)
     update commitments.commitment c set amount = c.amount + 0.01 * monthly.n
     from monthly where c.id = monthly.id and monthly.n <= 2;`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(
    output,
    /^Coût mensuel : 1 écart\n {2}engagement [0-9a-f-]{36}, utilisateur \w+\n {2}à part, écart d'un centime : 1 engagement$/m,
  )
  assert.match(output, /^Échéances en attente : 2 écarts$/m)
})

test('a schedule, a share or a reserve that changes shows in what the commitments compute', async () => {
  const from = branchWith(
    'commitments',
    `update commitments.financing_installment set amount = amount + 1
     where id = (select id from commitments.financing_installment where movement_id is null
                 order by commitment_id, position limit 1);
     update recoveries.advance_share set amount = amount - 1 where per_occurrence;
     update ledger.movement set amount = amount + 1
     where id in (select movement_id from recoveries.reserve_funding);
     update commitments.commitment set next_due_on = next_due_on + 1 where kind = 'subscription';`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  for (const title of [
    'Attendu en retour',
    'Avancement des financements',
    'Réserves et couvertures',
    'Ce que disent les listes',
  ])
    assert.match(
      output,
      new RegExp(`^${title} : \\d+ écarts?\\n {2}engagement [0-9a-f-]{36}, utilisateur \\w+$`, 'm'),
    )
})

test('one link lost stops the delivery, though no balance moves', async () => {
  const from = branchWith(
    'link',
    `update ledger.movement set category_id = null
     where id = (select id from ledger.movement where category_id is not null order by id limit 1);`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Soldes du jour : identique$/m)
  assert.match(output, /^Liens : 1 écart\n {2}movement\.category_id [0-9a-f-]{36}$/m)
})

test('a payment lost, one moved to another commitment and one added stop the delivery', async () => {
  // The column of the movement keeps saying what it said: only the table of the module is wrong.
  const from = branchWith(
    'payments',
    `with paid as (
       select p.movement_id, row_number() over (order by p.movement_id) as n from commitments.payment p
       where not exists (select from commitments.financing_installment i where i.movement_id = p.movement_id))
     delete from commitments.payment p using paid where p.movement_id = paid.movement_id and paid.n = 1;
     update commitments.payment p set commitment_id =
       (select c.id from commitments.commitment c where c.id <> p.commitment_id order by c.id limit 1)
     where p.movement_id = (select movement_id from commitments.financing_installment
                            where movement_id is not null order by movement_id limit 1);
     insert into commitments.payment (movement_id, commitment_id)
     select (select id from ledger.movement where commitment_id is null order by id limit 1),
            (select id from commitments.commitment order by id limit 1);`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.doesNotMatch(output, /movement\.commitment_id/)
  assert.match(output, /^Paiements : 4 écarts$/m)
  for (const gap of [
    'movement [0-9a-f-]{36}, lien perdu',
    'movement [0-9a-f-]{36}, lien vers un autre engagement',
    'movement [0-9a-f-]{36}, lien ajouté',
    'financing_installment [0-9a-f-]{36}, réglée par un mouvement qui ne paie pas son engagement',
  ])
    assert.match(output, new RegExp(`^ {2}${gap}$`, 'm'))
})

test('a refund or money received lost, added or moved stops the delivery', async () => {
  // The columns keep saying what they said: only the tables of the module are wrong.
  const from = branchWith(
    'recoveries',
    `create temp table ranked as select movement_id, row_number() over (order by movement_id) as n from recoveries.refund;
     delete from recoveries.refund r using ranked where ranked.movement_id = r.movement_id and n = 1;
     update recoveries.refund r set share_id =
       (select o.id from recoveries.advance_share o join recoveries.advance_share s on s.id = r.share_id
        where o.debtor_actor_id <> s.debtor_actor_id order by o.id limit 1)
     from ranked where ranked.movement_id = r.movement_id and n = 2;
     insert into recoveries.refund
     select (select id from ledger.movement where kind = 'income' and refunds_share_id is null
               and reserves_commitment_id is null order by id limit 1),
            (select id from recoveries.advance_share order by id limit 1);
     update recoveries.reserve_funding f set commitment_id =
       (select id from commitments.commitment where id <> f.commitment_id order by id limit 1)
     where movement_id = (select min(movement_id::text)::uuid from recoveries.reserve_funding);
     delete from recoveries.reserve_funding
     where movement_id = (select max(movement_id::text)::uuid from recoveries.reserve_funding);`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Liens : identique$/m)
  const movement = ' {2}movement [0-9a-f-]{36}, lien'
  assert.match(output, /^Remboursements : 3 écarts$/m)
  for (const gap of ['perdu', 'vers une autre part', 'ajouté'])
    assert.match(output, new RegExp(`^${movement} ${gap}$`, 'm'))
  assert.match(output, /^Réserves : 2 écarts$/m)
  assert.match(output, new RegExp(`^${movement} vers un autre engagement$`, 'm'))
})

/** One row of what the demo shares: a month of transport paid back in full, or the whole of a laptop still owed. */
async function sharedInTheDemo() {
  const sql = connect(seeded)
  try {
    const [month] = await sql`
      select m.id as movement, s.id as share, r.id as refund from ledger.movement m
      join commitments.commitment c on c.id = m.commitment_id join advance_share s on s.movement_id = m.id
      join ledger.movement r on r.refunds_share_id = s.id
      where c.label = 'Abonnement transports' order by m.happened_on limit 1`
    const [laptop] = await sql`
      select s.id as share from advance_share s join commitments.commitment c on c.id = s.commitment_id
      where c.label = 'Ordinateur pour Nora'`
    return { month, laptop }
  } finally {
    await sql.end()
  }
}

const owedBySomeoneElse = (share) => `
  update recoveries.advance_share s set debtor_actor_id =
    (select a.id from ledger.actor a where a.user_id = s.user_id and a.id <> s.debtor_actor_id order by a.id limit 1)
  where s.id = '${share}';`

for (const [name, change, gaps] of [
  [
    'a refund a cent off',
    ({ month }) => `update ledger.movement set amount = amount - 0.01 where id = '${month.refund}';`,
    ({ month }) => ({ net: [`movement ${month.movement}`], claims: [`advance_share ${month.share}`] }),
  ],
  [
    'a share of an expense owed by someone else',
    ({ month }) => owedBySomeoneElse(month.share),
    ({ month }) => ({ net: [`movement ${month.movement}`], claims: [] }),
  ],
  [
    'a claim owed by someone else',
    ({ laptop }) => owedBySomeoneElse(laptop.share),
    ({ laptop }) => ({ net: [], claims: [`advance_share ${laptop.share}`] }),
  ],
  [
    'a plan a day late',
    ({ laptop }) =>
      `update recoveries.advance_share_installment set due_on = due_on + 1 where share_id = '${laptop.share}';`,
    ({ laptop }) => ({ net: [], claims: [`advance_share ${laptop.share}`] }),
  ],
])
  test(`${name} stops the delivery, and names what it changed`, async () => {
    const shared = await sharedInTheDemo()
    const from = branchWith(name.replaceAll(' ', '-'), change(shared))
    const { code, output, last } = await rehearse(backup, { from })
    assert.equal(code, 1, output)
    assert.match(last, REFUSED)
    const { net, claims } = gaps(shared)
    assert.deepEqual(gapsUnder(output, 'Net par mouvement'), net)
    assert.deepEqual(gapsUnder(output, 'Créances'), claims)
    assert.deepEqual(gapsUnder(output, 'Remboursements'), [])
  })

/** What a check names as a gap, without the user it belongs to: what it tells apart comes after. */
function gapsUnder(output, title) {
  const [, rows] = new RegExp(`^${title} : .+\\n((?: {2}(?! |à part).*\\n)*)`, 'm').exec(output)
  return rows.split('\n').flatMap((row) => (row ? [row.trim().replace(/, utilisateur \w+$/, '')] : []))
}

/** What the demo holds: the first trade of a kind in an asset, by its name, the one only followed, and a day of its history. */
async function heldInTheDemo() {
  const sql = connect(seeded)
  try {
    const trades = await sql`
      select distinct on (a.name, o.type) a.name, o.type, o.id, o.account_id, o.asset_id
      from investment_operation o join asset a on a.id = o.asset_id order by a.name, o.type, o.operated_on`
    const [{ followed, day }] = await sql`
      select id as followed, (current_date - 30)::text as day from asset where name = 'Air Liquide'`
    const trade = (asset, kind) => trades.find(({ name, type }) => name === asset && type === kind)
    return { trade, followed, day }
  } finally {
    await sql.end()
  }
}

const lineOf = ({ account_id, asset_id }) => `compte ${account_id}, actif ${asset_id}`

test('a quantity, a transfer and a price that change stop the delivery, each under what it makes', async () => {
  const { trade, followed, day } = await heldInTheDemo()
  const [bought, bitcoin] = [trade('ETF S&P 500', 'buy'), trade('Bitcoin', 'buy')]
  const from = branchWith(
    'holdings',
    `update investment_operation set quantity = quantity + 0.00000001 where id = '${bought.id}';
     update ledger.movement set amount = amount + 1
     where id = (select id from ledger.movement where target_account_id = '${bitcoin.account_id}' order by happened_on limit 1);
     update market.instrument_price set price = price + 0.00000001
     where quoted_on = '${day}' and instrument_id = (select instrument_id from asset where id = '${followed}');`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.deepEqual(gapsUnder(output, 'Positions'), [`${lineOf(bought)} (quantité, coût moyen)`])
  assert.deepEqual(gapsUnder(output, 'Comptes de placement'), [
    `compte ${bitcoin.account_id} (espèces, valeur, apports)`,
  ])
  assert.deepEqual(gapsUnder(output, 'Opérations'), [`opération ${bought.id} (quantité)`])
  const days = gapsUnder(output, 'Valeur par jour')
  assert.ok(days.includes(`actif ${followed}, cours, 1 jour à partir du ${day}`), output)
  for (const name of [
    'valeur du portefeuille',
    'espèces du portefeuille',
    'apports du portefeuille',
    'jalons',
  ])
    assert.ok(
      days.some((gap) => gap.startsWith(`${name}, `)),
      output,
    )
})

/** Puts what is wrong in place of what is right in a file of this copy. */
function rewrite(copy, file, changes) {
  const path = join(copy, file)
  let code = readFileSync(path, 'utf8')
  for (const [right, wrong] of changes) {
    assert.equal(code.split(right).length, 2, `said once: ${right}`)
    code = code.replace(right, wrong)
  }
  writeFileSync(path, code)
}

/** This version of the repository, computing what is held otherwise: each change is for one check to see. */
function holdingOtherwise() {
  const copy = branchWith('holding-otherwise')
  rewrite(copy, 'packages/core/src/db/datasources/investments.ts', [
    // A sale that leaves its cost behind.
    ['else w.cost * (1 - t.quantity / w.quantity)', 'else w.cost'],
    // Contributions that forget what was taken out.
    ['then m.amount else -m.amount end), 0', 'then m.amount + 1 else -m.amount end), 0'],
    // Two operations of one day listed from the first recorded.
    ['o.operated_on desc, o.created_at desc`', 'o.operated_on desc, o.created_at`'],
    // A day valued at the close of the day before.
    ['and p.quoted_on <= h.day', 'and p.quoted_on < h.day'],
  ])
  return copy
}

/** Gives each operation the entry of the cash it moved, as the gesture that records it does. */
const WITH_THEIR_CASH = `
  update ledger.cash_entry e set happened_on = o.operated_on from investment_operation o where o.cash_entry_id = e.id;
  with entry as materialized (
    select id as operation_id, gen_random_uuid() as id, user_id, account_id, operated_on,
           case when type in ('sell', 'dividend') then amount else -amount end as amount
    from investment_operation where cash_entry_id is null
  ), recorded as (
    insert into ledger.cash_entry (id, user_id, account_id, happened_on, amount)
    select id, user_id, account_id, operated_on, amount from entry
  )
  update investment_operation o set cash_entry_id = entry.id from entry where entry.operation_id = o.id`

test('what is held computed otherwise stops the delivery, though no row moves', async () => {
  const { trade, day } = await heldInTheDemo()
  const sold = trade('Bitcoin', 'sell')
  const file = await backupWith(
    'same_day',
    `insert into investment_operation (user_id, account_id, type, amount, operated_on)
     select user_id, account_id, 'fee', 1, '${day}' from investment_operation where id = '${sold.id}'`,
    `insert into investment_operation (user_id, account_id, type, amount, operated_on)
     select user_id, account_id, 'fee', 2, '${day}' from investment_operation where id = '${sold.id}'`,
    WITH_THEIR_CASH,
  )
  const { code, output, last } = await rehearse(file, { from: holdingOtherwise() })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.deepEqual(gapsUnder(output, 'Positions'), [`${lineOf(sold)} (coût moyen, coût, gain)`])
  const accounts = gapsUnder(output, 'Comptes de placement')
  assert.equal(accounts.length, 4, output)
  assert.ok(accounts.includes(`compte ${sold.account_id} (coût, apports, performance, masses)`), output)
  assert.ok(accounts.includes('tous les comptes (masses)'), output)
  assert.deepEqual(gapsUnder(output, 'Opérations'), [`l'ordre des opérations à partir du ${day}`])
  assert.match(gapsUnder(output, 'Valeur par jour')[0], /^valeur du portefeuille, \d+ jours à partir du /)
  for (const title of ['Soldes du jour', 'Liens', 'Autres valeurs enregistrées'])
    assert.match(output, new RegExp(`^${title} : identique$`, 'm'))
})

/** This version of the repository, losing what it says beside the figures of a line: no row and no amount of a line moves. */
function sayingLess() {
  const copy = branchWith('saying-less')
  rewrite(copy, 'packages/core/src/services/investments.ts', [
    // An asset only followed is forgotten, and the others keep no title.
    ['return assets.map((a) => {', "return assets.filter((a) => a.name !== 'Air Liquide').map((a) => {"],
    ['return { ...a, instrument, nature:', 'return { ...a, instrument: null, nature:'],
    ['return await assetPricesDs(db(), userId)', 'return new Map()'],
    // The home page adds nothing to the balances.
    ['value: held.reduce((sum, p) => sum + Number(p.value ?? 0), 0),', 'value: 0,'],
    ['masses: byNature(held),', 'masses: [],'],
  ])
  rewrite(copy, 'packages/core/src/db/datasources/investments.ts', [
    ['coalesce(q.quoted_at, a.manual_priced_on::timestamptz) as priced_at', 'null::timestamptz as priced_at'],
  ])
  return copy
}

test('a reading that loses an asset, its title, its last price or a total stops the delivery, though no row moves', async () => {
  const { trade, followed } = await heldInTheDemo()
  const quoted = "where instrument_id = (select instrument_id from asset where name = 'Air Liquide')"
  const file = await backupWith(
    'unpriced',
    `delete from market.instrument_price ${quoted}`,
    `delete from market.instrument_quote ${quoted}`,
  )
  const { code, output, last } = await rehearse(file, { from: sayingLess() })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  const bought = trade('ETF S&P 500', 'buy')
  const assets = gapsUnder(output, 'Actifs')
  assert.ok(assets.includes(`actif ${followed}, ligne disparue`), output)
  assert.ok(assets.includes(`actif ${bought.asset_id} (titre, dernier cours)`), output)
  assert.ok(gapsUnder(output, 'Positions').includes(`${lineOf(bought)} (date du cours)`), output)
  const accounts = gapsUnder(output, 'Comptes de placement')
  assert.ok(accounts.includes(`compte ${bought.account_id} (masses)`), output)
  assert.ok(accounts.includes('tous les comptes (valeur)'), output)
  for (const title of ['Opérations', 'Valeur par jour', 'Liens', 'Autres valeurs enregistrées'])
    assert.match(output, new RegExp(`^${title} : identique$`, 'm'))
})

test('a sale before its purchase and a quantity below zero, there from before, are named, and the delivery goes', async () => {
  const { trade } = await heldInTheDemo()
  const [sold, unlisted] = [trade('Bitcoin', 'sell'), trade('SCPI Patrimoine Démo', 'buy')]
  const file = await backupWith(
    'sold_first',
    `update investment_operation set operated_on = current_date - 500 where id = '${sold.id}'`,
    `insert into investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
     select user_id, account_id, asset_id, 'sell', quantity + 1, amount, operated_on + 1
     from investment_operation where id = '${unlisted.id}'`,
    // All of a line sold the day it was bought, then bought again, which is no fault.
    `insert into investment_operation (user_id, account_id, asset_id, type, quantity, amount, operated_on)
     select user_id, account_id, asset_id, again.type, quantity, amount, operated_on + later
     from investment_operation o cross join (values ('sell', 0), ('buy', 1)) again (type, later)
     where o.id = '${trade('ETF S&P 500', 'buy').id}'`,
    WITH_THEIR_CASH,
  )
  const { code, output, last } = await rehearse(file)
  assert.equal(code, 0, output)
  assert.equal(last, 'Verdict : la livraison peut partir.')
  assert.match(
    output,
    new RegExp(
      `^${[
        'Positions : identique',
        ' {2}à part, quantités négatives : 1 ligne',
        ` {4}${lineOf(unlisted)}`,
        'Comptes de placement : identique',
        'Opérations : identique',
        ' {2}à part, ventes avant leur achat : 1 vente',
        ` {4}opération ${sold.id}`,
        'Valeur par jour : identique',
      ].join('\\n')}$`,
      'm',
    ),
  )
})

/** Gives the two first lines of these purchases, both paid, each other's place in the contract. */
const swapped = (labels) => {
  const theirs = `commitment_id in (select id from commitments.commitment where label in (${labels}))`
  return [
    `update commitments.financing_installment set position = 103 - position where position <= 2 and ${theirs}`,
    `update commitments.financing_installment set position = position - 100 where position > 100 and ${theirs}`,
  ]
}

/** This version of the repository, giving what came back to the last payment of a purchase first. */
function servingTheLastFirst() {
  const copy = branchWith('last-first')
  const rule = join(copy, 'packages/recoveries/src/attribution.ts')
  const [inTurn, reversed] = ['a.rank - b.rank', 'b.rank - a.rank']
  const code = readFileSync(rule, 'utf8')
  assert.ok(code.includes(inTurn), 'the order of the payments is no longer said there')
  writeFileSync(rule, code.replace(inTurn, reversed))
  return copy
}

/** Two purchases paid in another order than their contract, and what came back does not cover them whole. */
const paidOutOfOrder = () =>
  backupWith(
    'reordered',
    ...swapped("'Lave-linge en 10 fois', 'Ordinateur pour Nora'"),
    // What was received no longer covers both payments, so their order says which one it covers.
    `update ledger.movement set amount = 90
     where reserves_commitment_id = (select id from commitments.commitment where label = 'Lave-linge en 10 fois')`,
    // Paid the same day, a microsecond apart: only the database tells which came first.
    `with paid as (
       select m.id, row_number() over (order by m.happened_on) as n, min(m.happened_on) over () as day
       from ledger.movement m join commitments.commitment c on c.id = m.commitment_id where c.label = 'Lave-linge en 10 fois')
     update ledger.movement m set happened_on = paid.day, created_at = '2026-01-01'::timestamptz + n * interval '1 microsecond'
     from paid where m.id = paid.id and n <= 2`,
  )

test('a purchase paid out of order costs its months otherwise: told apart, and the delivery goes', async () => {
  const { code, output, last } = await rehearse(await paidOutOfOrder())
  assert.equal(code, 0, output)
  assert.equal(last, 'Verdict : la livraison peut partir.')
  const purchases = ['Net par mouvement : identique', ...purchasesApart(disordered + 2), 'Créances : ']
  assert.match(output, new RegExp(`^${purchases.join('\\n')}`, 'm'))
  const months = ['Totaux mensuels : identique', ...monthsApart(disordered + 2), 'Échéances en attente : ']
  assert.match(output, new RegExp(`^${months.join('\\n')}`, 'm'))

  // What was received covers every payment of this one, in any order: nothing more to tell.
  const covered = await rehearse(await backupWith('covered', ...swapped("'Lave-linge en 10 fois'")))
  assert.equal(covered.code, 0, covered.output)
  const told = ['Net par mouvement : identique', ...purchasesApart(disordered), 'Créances : ']
  assert.match(covered.output, new RegExp(`^${told.join('\\n')}`, 'm'))
})

test('a version that gives what came back to the last payment first stops the delivery', async () => {
  const sql = connect(seeded)
  // What came back covers one of its three payments: the last one here, the first one when they are served in turn.
  const paid = await sql`
    select m.id from ledger.movement m join commitments.commitment c on c.id = m.commitment_id
    where c.label = 'Ordinateur pour Nora' order by m.happened_on`
  await sql.end()
  assert.equal(paid.length, 3)

  const { code, output, last } = await rehearse(await paidOutOfOrder(), { from: servingTheLastFirst() })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.ok(gapsUnder(output, 'Net par mouvement').includes(`movement ${paid[2].id}`), output)
  assert.doesNotMatch(output, /à part, achat payé dans un autre ordre/)
})

/** This version of the repository, giving what an ended commitment leaves back to the first money received. */
function givingBackTheFirst() {
  const copy = branchWith('first-back')
  const rule = join(copy, 'packages/recoveries/src/net.ts')
  const latestFirst = 'of funds.toReversed()'
  const code = readFileSync(rule, 'utf8')
  assert.ok(code.includes(latestFirst), 'who gets back what is left is no longer said there')
  writeFileSync(rule, code.replace(latestFirst, 'of funds'))
  return copy
}

test('what an ended commitment leaves given back to the wrong income stops the delivery, though no month moves', async () => {
  // Two people paid ahead for a subscription that ended before its money was spent.
  const file = await backupWith(
    'given_back',
    `insert into ledger.movement (user_id, happened_on, amount, source_actor_id, target_account_id, reserves_commitment_id)
     select c.user_id, (select min(happened_on) from ledger.movement where commitment_id = c.id) - 3 + a.n, 900 - 200 * a.n, a.id,
            c.account_id, c.id
     from commitments.commitment c
     cross join lateral (select id, row_number() over (order by id)::int as n from ledger.actor
                         where user_id = c.user_id order by id limit 2) a
     where c.label = 'Journal en ligne' and c.cancelled_on is not null`,
  )
  const right = await rehearse(file)
  assert.equal(right.code, 0, right.output)
  assert.match(right.output, /^Net par mouvement : identique$/m)

  const { code, output, last } = await rehearse(file, { from: givingBackTheFirst() })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Totaux mensuels : identique$/m)
  assert.match(output, /^Réserves et couvertures : identique$/m)
  assert.match(output, /^Net par mouvement : 2 écarts\n( {2}movement [0-9a-f-]{36}, utilisateur \w+\n){2}/m)
})

test('shares, refunds and plans already over a rule are named, and the delivery goes', async () => {
  const shares = 'select id from advance_share where not per_occurrence'
  const file = await backupWith(
    'over',
    `update advance_share s set amount = m.amount + 1 from ledger.movement m
     where m.id = s.movement_id and s.id = (${shares} and movement_id is not null order by id limit 1)`,
    `update ledger.movement set amount = 5000
     where id = (select id from ledger.movement where refunds_share_id is not null order by id desc limit 1)`,
    `update advance_share_installment set amount = amount + 1
     where id = (select id from advance_share_installment order by id limit 1)`,
  )
  const { code, output, last } = await rehearse(file)
  assert.equal(code, 0, output)
  assert.equal(last, 'Verdict : la livraison peut partir.')
  assert.match(
    output,
    new RegExp(
      `^Créances : identique\\n${[
        ' {2}à part, parts au-dessus de leur dépense : 1 dépense',
        ' {4}movement [0-9a-f-]{36}',
        ' {2}à part, remboursements au-dessus de leur part : 1 part',
        ' {4}advance_share [0-9a-f-]{36}',
        ' {2}à part, plan qui ne fait pas sa part : 1 part',
        ' {4}advance_share [0-9a-f-]{36}',
      ].join('\\n')}$`,
      'm',
    ),
  )
})

test('a day that changes between the two readings asks for another run, and judges nothing', async () => {
  // The branch reads once midnight has passed.
  const from = branchWith('midnight')
  rewrite(from, 'packages/platform/src/clock.ts', [
    ['return instantOf(Date.now())', 'return instantOf(Date.now() + 86_400_000)'],
  ])
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 2, output)
  assert.match(output, /^Le jour a changé pendant la répétition : relance-la\.$/m)
  assert.equal(last, "Verdict : la répétition n'a pas pu se faire, la livraison n'est pas vérifiée.")
})

test('a table the migration fills has its statistics when the branch reads it', async () => {
  const from = branchWith('filled', 'create table filled as select n from generate_series(1, 1000) n;')
  rewrite(from, 'packages/core/src/services/investments.ts', [
    [
      'const assets = await listAssetsDs(sql, userId)',
      `const assets = await listAssetsDs(sql, userId)
       const [filled] = await sql\`select reltuples from pg_class where oid = 'filled'::regclass\`
       if (filled?.reltuples !== 1000) throw new Error('no statistics')`,
    ],
  ])
  const { code, output } = await rehearse(backup, { from })
  assert.equal(code, 0, output)
})

test('figures the branch can no longer read stop the delivery, without the row the error quotes', async () => {
  // The refunds, in the table of their module: the version in service only knows the column of the movement.
  const from = branchWith(
    'unreadable',
    `create function quoted(t text) returns uuid language plpgsql as
       $$ begin raise exception 'cannot read %', t; end $$;
     alter table recoveries.refund rename to refund_kept;
     create view recoveries.refund as
       select r.movement_id, quoted(a.name) as share_id
       from recoveries.refund_kept r join ledger.movement m on m.id = r.movement_id
       join ledger.actor a on a.id = m.source_actor_id;`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^La nouvelle version ne lit pas la copie migrée : .*P0001/m)
  assert.doesNotMatch(output, /cannot read/)
})

test('a name, a period, a schedule and a plan over the new bounds are told apart: they are read, and corrected', async () => {
  const file = await backupWith(
    'lifted',
    `update commitments.commitment set label = repeat('x', 300)
     where id = (select id from commitments.commitment where kind = 'subscription' order by id limit 1)`,
    `update commitments.commitment set period_count = 1000
     where id = (select id from commitments.commitment where kind = 'subscription' order by id desc limit 1)`,
    `with financing as (select id from commitments.commitment where label = 'Vélo électrique'),
     added as (
       insert into commitments.financing_installment (commitment_id, position, due_on, amount)
       select financing.id, 100 + n, date '2040-01-01' + n, 1 from financing, generate_series(1, 1601) n
       returning commitment_id)
     update commitments.commitment c set installments_total = c.installments_total + 1601, total_amount = c.total_amount + 1601
     from financing where c.id = financing.id`,
    // A plan of 1601 payments that still makes its share, to the cent.
    `with planned as (
       select s.id, s.amount from advance_share s join commitments.commitment c on c.id = s.commitment_id
       where c.label = 'Ordinateur pour Nora'),
     dropped as (delete from advance_share_installment l using planned where l.share_id = planned.id and l.position > 1),
     lengthened as (
       insert into advance_share_installment (share_id, position, due_on, amount)
       select planned.id, n, date '2040-01-01' + n, 0.01 from planned, generate_series(1000, 2599) n)
     update advance_share_installment l set amount = planned.amount - 16
     from planned where l.share_id = planned.id and l.position = 1`,
  )
  const { code, output, last } = await rehearse(file)
  assert.equal(code, 0, output)
  assert.equal(last, 'Verdict : la livraison peut partir.')
  assert.match(
    output,
    new RegExp(
      `^Valeurs que les nouvelles bornes refusent : aucune\\n {2}à part, .+ : 6 valeurs\\n${[
        'commitments\\.commitment\\.label',
        'commitments\\.commitment\\.period_count',
        'commitments\\.commitment\\.installments_total',
        'commitments\\.financing_installment\\.amount',
        'recoveries\\.advance_share_installment\\.amount',
        'recoveries\\.advance_share_installment\\.position',
      ]
        .map((column) => ` {4}${column} [0-9a-f-]{36}`)
        .join('\\n')}$`,
      'm',
    ),
  )
})

test('a note too long and a blank name, which nothing refused until now, stop the delivery', async () => {
  const file = await backupWith(
    'bounds',
    `update ledger.movement set note = repeat('x', 10001) where id = (select id from ledger.movement order by id limit 1)`,
    `update ledger.category set group_label = '  ' where id = (select id from ledger.category order by id limit 1)`,
  )
  const { code, output, last } = await rehearse(file)
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Liens : identique$/m)
  assert.match(
    output,
    /^Valeurs que les nouvelles bornes refusent : 2 valeurs\n {2}ledger\.category\.group_label [0-9a-f-]{36}\n {2}ledger\.movement\.note [0-9a-f-]{36}$/m,
  )
})

test('a migration that fails stops the delivery, and its message, which may quote a row, is not shown', async () => {
  const from = branchWith(
    'failing',
    `do $$ begin raise exception 'cannot keep %', (select name from ledger.account limit 1); end $$;`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /P0001/)
  assert.doesNotMatch(output, /cannot keep/)
})

test('the version in service failing on the migrated database stops the delivery', async () => {
  const from = branchWith(
    'incompatible',
    `alter table activity add column colour text not null default 'grey';
     alter table activity alter column colour drop default;`,
  )
  const { code, output, last } = await rehearse(backup, { from })
  assert.equal(code, 1, output)
  assert.match(last, REFUSED)
  assert.match(output, /^Liens : identique$/m)
  // Every test that creates an activity: a run where none is played also counts a failure.
  assert.match(output, /^Tests de la version en service .+ : \d+ échecs?\n {2}(?!aucun test)/m)
})

test('a restore that fails is told without the rows it quotes, on the screen and in the log of the server', async () => {
  // The rows only pass this check where the setting is given, and a dump does not carry it.
  const constraint = `checked_${suffix}`
  const file = await backupWith(
    'broken',
    `alter database ${seeded}_broken set abacus.checked = 'yes'`,
    `set abacus.checked = 'yes';
     alter table ledger.account add constraint ${constraint} check (coalesce(current_setting('abacus.checked', true), '') = 'yes')`,
  )
  const since = new Date().toISOString()
  const { code, output, last } = await rehearse(file)
  assert.equal(code, 2, output)
  assert.match(output, /^La sauvegarde ne se restaure pas : table "account"$/m)
  assert.equal(last, "Verdict : la répétition n'a pas pu se faire, la livraison n'est pas vérifiée.")
  // The server is shared: only what this restore made it log is looked for.
  const { stdout, stderr } = await run('docker', ['logs', '--since', since, server])
  assert.ok(!(stdout + stderr).includes(constraint), 'the server logged the row it refused')
})

test('a file that is not a whole backup is refused, an encrypted one included', async () => {
  const files = {
    'plain.sql.gz': gzipSync('-- PostgreSQL database dump\n'),
    'encrypted.sql.gz.age': 'age-encryption.org/v1\n-> X25519 abc\n',
    'cut.sql.gz': readFileSync(backup).subarray(0, 30_000),
  }
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(work, name), content)
    const { code, output, last } = await rehearse(join(work, name))
    assert.equal(code, 2, `${name}: ${output}`)
    assert.match(last, /^Verdict : la répétition n'a pas pu se faire/)
  }
  assert.equal((await rehearse(join(work, 'missing.sql.gz'))).code, 2)
})

test('a backup older than the version in service is brought to it first, one already migrated is refused', async () => {
  const older = await backupWith(
    'older',
    `alter table ledger.account add constraint account_behavior_check check (true)`,
    `alter table ledger.movement add constraint movement_amount_check check (true),
       add constraint movement_original_amount_check check (true)`,
    `alter table ledger.card add constraint card_debit_mode_check check (true)`,
    `delete from schema_migrations where name = '0038_ledger_checks.sql'`,
  )
  const { code, output } = await rehearse(older)
  assert.equal(code, 0, output)
  assert.match(
    output,
    new RegExp(
      `^Plus ancienne que la version en service : 0038_ledger_checks\\.sql d'abord\\.\\n${MIGRATION}$`,
      'm',
    ),
  )

  const migrated = await backupWith(
    'migrated',
    `insert into schema_migrations (name) values ('0040_recoveries.sql')`,
  )
  const refused = await rehearse(migrated)
  assert.equal(refused.code, 2, refused.output)
  assert.match(refused.output, /^Cette sauvegarde est déjà passée par 0040_recoveries\.sql\.$/m)
})

test('a server that is not the local container is refused before anything is written', async () => {
  // A docker that answers for another server: a remote context, or a tunnel on the local port.
  const bin = join(work, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'docker'),
    '#!/bin/sh\ncase "$1" in ps) echo "abc pgvector/pgvector:pg16" ;; *) echo 7000000000000000000 ;; esac\n',
    { mode: 0o755 },
  )
  const { code, output } = await rehearse(backup, { env: { PATH: `${bin}:${process.env.PATH}` } })
  assert.equal(code, 2, output)
  assert.match(output, /n'est pas le conteneur local/)
})

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGHUP', 129],
])
  test(`${signal} in the middle takes the database and the folder away`, async () => {
    const child = start(backup)
    const end = finished(child)
    await saying(child, 'Sauvegarde restaurée')
    process.kill(-child.pid, signal)
    const { code: exit, last } = await end
    assert.equal(exit, code)
    assert.equal(last, "Verdict : répétition interrompue, la livraison n'est pas vérifiée.")
    assert.deepEqual(await leftovers(), [])
  })

test('nothing is left, and no output said a name or an amount', async () => {
  assert.deepEqual(await leftovers(), [])
  assert.ok(outputs.length >= 35)
  for (const output of outputs) assertSaysNothing(output)
  assert.ok(existsSync(backup), 'the backup is the person’s: it stays')
})
