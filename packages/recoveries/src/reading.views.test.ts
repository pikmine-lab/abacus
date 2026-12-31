import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { closeDb, db, inTransaction } from '@abacus/platform'
import { assertTestDatabase } from '@abacus/test-harness/database'
import { netOf } from './reading.ts'

/*
 * The net of a person with 4,800 installments: the figures of the views it
 * replaces, and in far less time. Everything is paid down its contract, the one
 * order both sides attribute money alike in. Nothing here reads the views any more
 * but an image deployed before this module, which a roll back serves again. This
 * file goes with them, at step 6 of issue #192.
 */

assertTestDatabase(process.env.DATABASE_URL ?? 'postgresql://unset/')

const OWNER = 'volume-owner'
const FINANCINGS = 320
const INSTALLMENTS = 15
const LIMIT_MS = 1000

async function empty(): Promise<void> {
  await inTransaction(async (tx) => {
    // Emptying auth_user names every table it empties.
    await tx`set local client_min_messages = warning`
    await tx`truncate auth_user cascade`
  })
}
after(async () => {
  await empty()
  await closeDb()
})

/** Every purchase is claimed for a third on its total and has a reserve; one in two is paid off. */
async function fill(): Promise<void> {
  await empty()
  await db()
    .unsafe(`
      insert into auth_user (id, name, email, "emailVerified") values ('${OWNER}', 'owner', 'owner@test.local', true);
      insert into ledger.account (id, user_id, name, behavior) values (md5('account')::uuid, '${OWNER}', 'Everyday', 'payment');
      insert into ledger.actor (id, user_id, name)
      values (md5('shop')::uuid, '${OWNER}', 'Shop'), (md5('friend')::uuid, '${OWNER}', 'Friend');

      create temp table line as
      select c, p, md5('purchase' || c)::uuid as commitment_id, md5('paid' || c || '-' || p)::uuid as movement_id,
             (20 + (c * 37 + p * 11) % 4000 / 100.0)::numeric(14,2) as amount,
             date '2024-01-01' + 30 * p + c % 28 as due_on, c % 2 = 0 or p <= 10 as paid
      from generate_series(1, ${FINANCINGS}) c, generate_series(1, ${INSTALLMENTS}) p;
      insert into commitments.commitment (id, user_id, kind, label, actor_id, account_id, amount, period_unit,
                                          next_due_on, installments_total, total_amount)
      select commitment_id, '${OWNER}', 'financing', 'Purchase', md5('shop')::uuid, md5('account')::uuid, max(amount),
             'month', max(due_on), ${INSTALLMENTS}, sum(amount)
      from line group by commitment_id;
      insert into ledger.movement (id, user_id, happened_on, amount, ghost, commitment_id, source_account_id, target_actor_id)
      select movement_id, '${OWNER}', due_on, amount, (c + p) % 13 = 0, commitment_id, md5('account')::uuid, md5('shop')::uuid
      from line where paid;
      insert into commitments.payment (movement_id, commitment_id) select movement_id, commitment_id from line where paid;
      insert into commitments.financing_installment (commitment_id, position, due_on, amount, movement_id)
      select commitment_id, p, due_on, amount, case when paid then movement_id end from line;

      insert into recoveries.advance_share (id, user_id, commitment_id, debtor_actor_id, amount)
      select md5('claim' || c)::uuid, '${OWNER}', commitment_id, md5('friend')::uuid, round(sum(amount) / 3, 2)
      from line group by c, commitment_id;
      insert into recoveries.advance_share (id, user_id, movement_id, debtor_actor_id, amount)
      select md5('part' || c)::uuid, '${OWNER}', movement_id, md5('friend')::uuid, 5 from line where p = 3 and c % 3 = 0;

      create temp table income as
      select md5('back' || c || '-' || n)::uuid as id, md5('claim' || c)::uuid as share_id, null::uuid as commitment_id,
             c + 60 * n as days, (c * 53 + n * 17) % 5000 / 100.0 + 1 as amount, (c + n) % 11 = 0 as ghost
      from generate_series(1, ${FINANCINGS}) c, generate_series(1, 3) n
      union all
      select md5('part back' || c)::uuid, md5('part' || c)::uuid, null, 200, 2.5, false
      from generate_series(3, ${FINANCINGS}, 3) c
      union all
      select md5('gift' || c || '-' || n)::uuid, null, md5('purchase' || c)::uuid, 20 * n,
             (c * 71 + n * 29) % 30000 / 100.0 + 1, (c + n) % 7 = 0
      from generate_series(1, ${FINANCINGS}) c, generate_series(1, 2) n;
      insert into ledger.movement (id, user_id, happened_on, amount, ghost, refunds_share_id, reserves_commitment_id,
                                   source_actor_id, target_account_id)
      select id, '${OWNER}', date '2024-01-01' + days, amount, ghost, share_id, commitment_id,
             md5('friend')::uuid, md5('account')::uuid
      from income;
      insert into recoveries.refund (movement_id, share_id) select id, share_id from income where share_id is not null;
      insert into recoveries.reserve_funding (movement_id, commitment_id)
      select id, commitment_id from income where commitment_id is not null;
      drop table line, income;
      analyze;
    `)
    .simple()
}

type Row = { about: string } & Record<string, unknown>
const byId = (rows: readonly Row[]) =>
  new Map(rows.map(({ about, ...row }): [string, unknown] => [about, { ...row }]))

test('the net of 4,800 installments is that of the views, and takes less than a second', async (t) => {
  await fill()
  const sql = db()
  const [{ lines }] = await sql<[{ lines: number }]>`
    select count(*)::int as lines from commitments.financing_installment
  `
  assert.equal(lines, 4800)

  const took: number[] = []
  for (let times = 0; times < 3; times++) {
    const start = performance.now()
    await netOf(sql, OWNER)
    took.push(performance.now() - start)
  }
  t.diagnostic(`read in ${took.map((ms) => ms.toFixed(0)).join(', ')} ms`)
  // The fastest: what else the machine is doing is not what is measured.
  assert.ok(Math.min(...took) < LIMIT_MS, `${Math.min(...took).toFixed(0)} ms`)

  const { byMovement, reserves, coverages, releases } = await netOf(sql, OWNER)
  assert.ok(byMovement.size > 3000 && releases.length > 0, 'too little came back')
  assert.deepEqual(
    byId(
      [...byMovement].map(([about, r]) => ({
        about,
        refunded: r.refunded,
        counted: r.counted,
        lastRefundedOn: r.lastRefundedOn,
        shareRefunded: r.ofShares,
        drawn: r.drawn,
      })),
    ),
    byId(
      await sql<Row[]>`
        select movement_id as about, refunded, counted, last_refunded_on, share_refunded, drawn from expense_refund
      `,
    ),
  )
  assert.deepEqual(
    byId([...reserves].map(([about, reserve]) => ({ about, ...reserve }))),
    byId(
      await sql<Row[]>`
        select commitment_id as about, received, drawn, remaining, released_on from commitment_reserve
      `,
    ),
  )
  assert.deepEqual(
    byId(releases.map(({ movementId, ...release }) => ({ about: movementId, ...release }))),
    byId(
      await sql<Row[]>`
        select movement_id as about, released_on, released from reserve_release where released > 0
      `,
    ),
  )
  assert.deepEqual(
    byId(
      [...coverages].map(([about, c]) => ({
        about,
        covered: c.covered,
        ahead: c.ahead,
        refundsCovered: c.refunds?.covered ?? null,
        refundsAhead: c.refunds?.ahead ?? null,
      })),
    ),
    byId(
      await sql<Row[]>`
        select commitment_id as about, covered, ahead, refunds_covered, refunds_ahead from financing_coverage
      `,
    ),
  )
})
