import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { closeDb, db, inTransaction, Refusal, type RefusalCode } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import {
  addAlias,
  createActor,
  editActor,
  findActor,
  listActors,
  mergeActors,
  resolveActor,
} from './actors.ts'
import { actorOf } from './rows.ts'

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'actors-owner'
const STRANGER = 'actors-stranger'
const MISSING = '00000000-0000-4000-8000-000000000000'

async function emptyActors(): Promise<void> {
  await db()`delete from ledger.movement where user_id in (${OWNER}, ${STRANGER})`
  await db()`delete from ledger.actor where user_id in (${OWNER}, ${STRANGER})`
}

async function empty(): Promise<void> {
  await emptyActors()
  await db()`delete from ledger.account where user_id in (${OWNER}, ${STRANGER})`
  await db()`delete from auth_user where id in (${OWNER}, ${STRANGER})`
}

let account = ''

before(async () => {
  await empty()
  for (const id of [OWNER, STRANGER])
    await db()`
      insert into auth_user (id, name, email, "emailVerified") values (${id}, ${id}, ${`${id}@test.local`}, true)
    `
  const [created] = await db()<[{ id: string }]>`
    insert into ledger.account (user_id, name, behavior) values (${OWNER}, 'Main', 'payment') returning id
  `
  account = created.id
})
beforeEach(emptyActors)
after(async () => {
  await empty()
  await closeDb()
})

const refusal = (code: RefusalCode) => (error: unknown) => error instanceof Refusal && error.code === code

/** Every actor of the owner with its aliases, as a list of names. */
const names = async () => (await listActors(db(), OWNER)).map((actor) => [actor.name, actor.aliases])

const expenseTo = (actorId: string) => db()`
  insert into ledger.movement (user_id, happened_on, amount, source_account_id, target_actor_id)
  values (${OWNER}, '2026-01-10', 12, ${account}, ${actorId})
`
const incomeFrom = (actorId: string) => db()`
  insert into ledger.movement (user_id, happened_on, amount, source_actor_id, target_account_id)
  values (${OWNER}, '2026-01-11', 500, ${actorId}, ${account})
`

test('resolves an actor by canonical name, alias, and case-insensitively', async () => {
  const actor = await createActor(db(), OWNER, { name: "McDonald's", aliases: ['McDo', 'Macdo'] })

  assert.equal((await findActor(db(), OWNER, "mcdonald's")).match?.id, actor.id)
  assert.equal((await findActor(db(), OWNER, 'MACDO')).match?.id, actor.id)
})

test('suggests close names instead of matching', async () => {
  const actor = await createActor(db(), OWNER, { name: "McDonald's" })

  const resolution = await findActor(db(), OWNER, 'McDonald')
  assert.equal(resolution.match, null)
  assert.equal(resolution.suggestions[0]?.id, actor.id)
})

test('a close alias suggests its actor, the closest first, and never one of someone else', async () => {
  await createActor(db(), OWNER, { name: 'Station Total', aliases: ['Boulangerie'] })
  await createActor(db(), OWNER, { name: 'Boulangerie Martin' })
  await createActor(db(), STRANGER, { name: 'Boulangerie Martine' })

  const { match, suggestions } = await findActor(db(), OWNER, 'Boulangerie Marti')
  assert.equal(match, null)
  assert.deepEqual(
    suggestions.map((actor) => actor.name),
    ['Boulangerie Martin', 'Station Total'],
  )
  assert.ok(suggestions.every((actor) => actor.score > 0.3 && actor.score < 1))
  assert.deepEqual(await findActor(db(), OWNER, 'Xyz'), { match: null, suggestions: [] })
})

test('rejects a duplicate name or alias', async () => {
  await createActor(db(), OWNER, { name: 'Glovo', aliases: ['glv'] })

  await assert.rejects(createActor(db(), OWNER, { name: 'glovo' }), refusal('actor_exists'))
  const other = await createActor(db(), OWNER, { name: 'Uber Eats' })
  await assert.rejects(addAlias(db(), OWNER, other.id, 'GLV'), refusal('alias_taken'))
})

test('an actor whose alias is taken is not created at all', async () => {
  await createActor(db(), OWNER, { name: 'Glovo', aliases: ['glv'] })

  await assert.rejects(
    inTransaction((tx) => createActor(tx, OWNER, { name: 'Uber Eats', aliases: ['UE', 'Glv'] })),
    refusal('actor_exists'),
  )
  assert.deepEqual(await names(), [['Glovo', ['glv']]])
})

test('an alias may repeat the name of another actor, and the name then answers first', async () => {
  // Ten pairs: an order left to the database would get some of them wrong.
  for (let pair = 0; pair < 10; pair++) {
    const holder = await createActor(db(), OWNER, { name: `Holder ${pair}` })
    const named = await createActor(db(), OWNER, { name: `Shared ${pair}` })
    await addAlias(db(), OWNER, holder.id, `shared ${pair}`)
    assert.equal((await findActor(db(), OWNER, `SHARED ${pair}`)).match?.id, named.id)
  }
  // The other way round too: a new name may be the alias of another actor.
  await createActor(db(), OWNER, { name: 'Bakery', aliases: ['Corner'] })
  await createActor(db(), OWNER, { name: 'Corner' })
})

test('two people name their actors alike without meeting', async () => {
  const mine = await createActor(db(), OWNER, { name: 'Glovo', aliases: ['glv'], note: 'meals' })
  const theirs = await createActor(db(), STRANGER, { name: 'Glovo', aliases: ['glv'] })

  assert.deepEqual(mine, { id: mine.id, userId: OWNER, name: 'Glovo', note: 'meals' })
  assert.equal((await findActor(db(), OWNER, 'glv')).match?.id, mine.id)
  assert.equal((await findActor(db(), STRANGER, 'glv')).match?.id, theirs.id)
  assert.deepEqual([...(await listActors(db(), OWNER))], [{ ...mine, aliases: ['glv'] }])
})

test('a list of actors reads in the order of their names, each with its aliases in order', async () => {
  await createActor(db(), OWNER, { name: "McDonald's", aliases: ['McDo', 'Macdo'] })
  await createActor(db(), OWNER, { name: 'ACME' })
  assert.deepEqual(await names(), [
    ['ACME', []],
    ["McDonald's", ['Macdo', 'McDo']],
  ])
})

test('an actor is resolved by its id, by any of its names, or created when asked to', async () => {
  const bakery = await createActor(db(), OWNER, { name: 'Bakery', aliases: ['Bread'] })

  assert.deepEqual(await resolveActor(db(), OWNER, { id: bakery.id }), { actor: bakery, created: false })
  for (const create of [true, false])
    assert.deepEqual(await resolveActor(db(), OWNER, { name: 'bread', create }), {
      actor: bakery,
      created: false,
    })

  await assert.rejects(
    resolveActor(db(), OWNER, { name: 'Butcher', create: false }),
    refusal('actor_unknown'),
  )
  const butcher = await resolveActor(db(), OWNER, { name: 'Butcher', create: true })
  assert.equal(butcher.created, true)
  assert.deepEqual(butcher.actor, await actorOf(db(), OWNER, butcher.actor.id))
  assert.equal(butcher.actor.name, 'Butcher')
})

test('an actor recorded with blanks around its name or its alias answers to it, and no second one is created', async () => {
  const store = await createActor(db(), OWNER, { name: ' Carrefour  ', aliases: ['\tCarrouf\u00a0'] })

  for (const name of ['Carrefour', 'carrefour ', 'CARROUF']) {
    assert.equal((await findActor(db(), OWNER, name)).match?.id, store.id, name)
    const { actor, created } = await resolveActor(db(), OWNER, { name, create: true })
    assert.deepEqual([actor.id, created], [store.id, false], name)
  }
  await assert.rejects(createActor(db(), OWNER, { name: 'carrefour' }), refusal('actor_exists'))
  await assert.rejects(
    createActor(db(), OWNER, { name: 'Bio', aliases: ['carrouf'] }),
    refusal('actor_exists'),
  )
  const market = await createActor(db(), OWNER, { name: 'Market' })
  await assert.rejects(editActor(db(), OWNER, market.id, { name: 'Carrefour' }), refusal('actor_exists'))
  await assert.rejects(addAlias(db(), OWNER, market.id, 'Carrouf'), refusal('alias_taken'))

  // The blanks are found, never rewritten, and its own name may lose them.
  assert.equal((await findActor(db(), OWNER, 'Carrefour')).match?.name, ' Carrefour  ')
  assert.equal((await editActor(db(), OWNER, store.id, { name: 'Carrefour' })).name, 'Carrefour')
})

test('the actor that bears exactly the name asked for answers before those that have blanks around it', async () => {
  // Ten of each: an order left to the database would get some of them wrong.
  for (let pair = 0; pair < 10; pair++) {
    await createActor(db(), OWNER, { name: `Shop ${pair} ` })
    const [exact] = await db()<[{ id: string }]>`
      insert into ledger.actor (user_id, name) values (${OWNER}, ${`Shop ${pair}`}) returning id
    `
    assert.equal((await findActor(db(), OWNER, `SHOP ${pair}`)).match?.id, exact.id)
    // Both already there, each is still corrected under the name it has.
    assert.equal((await editActor(db(), OWNER, exact.id, { name: `SHOP ${pair}` })).name, `SHOP ${pair}`)

    const aliased = await createActor(db(), OWNER, { name: `Holder ${pair}`, aliases: [`Short ${pair}`] })
    await createActor(db(), OWNER, { name: `Short ${pair} ` })
    assert.equal((await findActor(db(), OWNER, `short ${pair}`)).match?.id, aliased.id)
  }
})

test('two actors that only blanks tell apart are merged, whichever goes', async () => {
  const kept = await createActor(db(), OWNER, { name: 'Carrefour ', aliases: ['Market '] })
  for (const name of ['Carrefour', 'Market']) {
    const [duplicate] = await db()<[{ id: string }]>`
      insert into ledger.actor (user_id, name) values (${OWNER}, ${name}) returning id
    `
    await mergeActors(db(), OWNER, { keepId: kept.id, absorbedId: duplicate.id })
    assert.equal((await findActor(db(), OWNER, name)).match?.id, kept.id)
  }
  assert.equal((await names()).length, 1)
})

test('an actor created on the way leaves with the transaction that asked for it', async () => {
  await assert.rejects(
    inTransaction(async (tx) => {
      await resolveActor(tx, OWNER, { name: 'Butcher', create: true })
      throw new Refusal('bad_amount', 'the movement was refused')
    }),
    refusal('bad_amount'),
  )
  assert.deepEqual(await names(), [])
})

test('of two creations of one name at once, one is refused and records nothing', async () => {
  const outcomes = await Promise.allSettled([
    inTransaction((tx) => createActor(tx, OWNER, { name: 'Glovo', aliases: ['first'] })),
    inTransaction((tx) => createActor(tx, OWNER, { name: 'GLOVO', aliases: ['second'] })),
  ])
  const refused = outcomes.filter((outcome) => outcome.status === 'rejected')
  assert.equal(refused.length, 1)
  assert.ok(refusal('actor_exists')(refused[0]?.reason))
  const [kept] = await listActors(db(), OWNER)
  assert.equal((await names()).length, 1)
  assert.deepEqual(kept?.aliases, [kept?.name === 'Glovo' ? 'first' : 'second'])
})

test('a corrected name stops resolving, and what is not corrected stays', async () => {
  const actor = await createActor(db(), OWNER, { name: 'ACME Crop', note: 'client' })

  const renamed = await editActor(db(), OWNER, actor.id, { name: 'ACME Corp' })
  assert.deepEqual(renamed, { ...actor, name: 'ACME Corp' })
  assert.equal((await findActor(db(), OWNER, 'ACME Corp')).match?.id, actor.id)
  assert.equal((await findActor(db(), OWNER, 'ACME Crop')).match, null)

  assert.deepEqual(await editActor(db(), OWNER, actor.id, { note: null }), { ...renamed, note: null })
  // An empty correction is not an error: it changes nothing.
  assert.deepEqual(await editActor(db(), OWNER, actor.id, {}), { ...renamed, note: null })
})

test('a name is corrected to a free one only, its own in another case included', async () => {
  const actor = await createActor(db(), OWNER, { name: 'acme' })
  await createActor(db(), OWNER, { name: 'Glovo' })

  assert.equal((await editActor(db(), OWNER, actor.id, { name: 'ACME' })).name, 'ACME')
  await assert.rejects(editActor(db(), OWNER, actor.id, { name: 'GLOVO' }), refusal('actor_exists'))
})

test('actor_not_found: the actor of someone else is refused as a missing one, and left as it is', async () => {
  const mine = await createActor(db(), OWNER, { name: 'Mine' })
  const theirs = await createActor(db(), STRANGER, { name: 'Theirs' })

  for (const id of [theirs.id, MISSING]) {
    await assert.rejects(resolveActor(db(), OWNER, { id }), refusal('actor_not_found'))
    await assert.rejects(editActor(db(), OWNER, id, { name: 'Taken' }), refusal('actor_not_found'))
    await assert.rejects(addAlias(db(), OWNER, id, 'Taken'), refusal('actor_not_found'))
    for (const input of [
      { keepId: mine.id, absorbedId: id },
      { keepId: id, absorbedId: mine.id },
    ])
      await assert.rejects(mergeActors(db(), OWNER, input), refusal('actor_not_found'))
  }
  assert.deepEqual([...(await listActors(db(), STRANGER))], [{ ...theirs, aliases: [] }])
  assert.deepEqual(await names(), [['Mine', []]])
})

test('the kept actor takes the movements, the aliases and the name of the one it absorbs', async () => {
  const keep = await createActor(db(), OWNER, { name: 'ACME', aliases: ['A.C.M.E.'], note: 'client' })
  const absorbed = await createActor(db(), OWNER, { name: 'ACME Corp', aliases: ['Acme Inc'] })
  await expenseTo(absorbed.id)
  await incomeFrom(absorbed.id)
  await incomeFrom(keep.id)

  assert.deepEqual(
    await inTransaction((tx) => mergeActors(tx, OWNER, { keepId: keep.id, absorbedId: absorbed.id })),
    keep,
  )
  assert.deepEqual(await names(), [['ACME', ['A.C.M.E.', 'ACME Corp', 'Acme Inc']]])
  const movements = await db()`
    select source_actor_id, target_actor_id from ledger.movement where user_id = ${OWNER} order by happened_on
  `
  assert.deepEqual(
    [...movements],
    [
      { sourceActorId: null, targetActorId: keep.id },
      { sourceActorId: keep.id, targetActorId: null },
      { sourceActorId: keep.id, targetActorId: null },
    ],
  )
})

test('an absorbed name one of the two already answers to is not added twice', async () => {
  const keep = await createActor(db(), OWNER, { name: 'ACME', aliases: ['acme corp'] })
  const absorbed = await createActor(db(), OWNER, { name: 'ACME Corp' })
  await mergeActors(db(), OWNER, { keepId: keep.id, absorbedId: absorbed.id })
  assert.deepEqual(await names(), [['ACME', ['acme corp']]])

  const twice = await createActor(db(), OWNER, { name: 'Acme Inc', aliases: ['ACME INC'] })
  await mergeActors(db(), OWNER, { keepId: keep.id, absorbedId: twice.id })
  assert.deepEqual(await names(), [['ACME', ['acme corp', 'ACME INC']]])
})

test('alias_taken: an absorbed name a third actor answers to refuses the merge, and nothing moves', async () => {
  const keep = await createActor(db(), OWNER, { name: 'ACME' })
  const absorbed = await createActor(db(), OWNER, { name: 'ACME Corp', aliases: ['Acme Inc'] })
  await createActor(db(), OWNER, { name: 'Holding', aliases: ['acme corp'] })
  await expenseTo(absorbed.id)
  const before = await names()

  await assert.rejects(
    inTransaction((tx) => mergeActors(tx, OWNER, { keepId: keep.id, absorbedId: absorbed.id })),
    refusal('alias_taken'),
  )
  assert.deepEqual(await names(), before)
  const [movement] = await db()`select target_actor_id from ledger.movement where user_id = ${OWNER}`
  assert.equal(movement?.targetActorId, absorbed.id)
})

test('merge_self: an actor is not absorbed by itself, however its id is written', async () => {
  const actor = await createActor(db(), OWNER, { name: 'ACME' })
  for (const absorbedId of [actor.id, actor.id.toUpperCase()])
    await assert.rejects(mergeActors(db(), OWNER, { keepId: actor.id, absorbedId }), refusal('merge_self'))
  assert.deepEqual(await names(), [['ACME', []]])
})
