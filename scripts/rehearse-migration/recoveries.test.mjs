import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claimsReader, readMovements, readNets } from './recoveries.mjs'

const euros = (amount) => ({ amount, currency: 'EUR' })
const CONTEXT = { userId: 'user-1', today: '2026-03-10' }

test('a claim reads the same through the service and through the entry', async () => {
  const service = {
    openClaims: async (userId, today) => {
      assert.deepEqual({ userId, today }, CONTEXT)
      return [
        {
          share: {
            id: 's1',
            debtorActorId: 'a1',
            amount: '45.00',
            refunded: '20.00',
            lastRefundedOn: '2026-03-02',
          },
          remaining: 25,
          accountId: 'c1',
          movement: { id: 'm1' },
          commitment: null,
          plan: [{ dueOn: '2026-03-02', amount: '45.00' }],
          nextDueOn: '2026-03-02',
          nextDueAmount: 25,
          lateAmount: 25,
        },
        {
          share: { id: 's2', debtorActorId: 'a2', amount: '30.00', refunded: '0.00', lastRefundedOn: null },
          remaining: 30,
          accountId: 'c1',
          movement: null,
          commitment: { id: 'e1' },
          plan: [],
          nextDueOn: null,
          nextDueAmount: null,
          lateAmount: 0,
        },
      ]
    },
  }
  const entry = {
    openClaims: async (context) => {
      assert.equal(context, CONTEXT)
      return {
        claims: [
          {
            id: 's1',
            debtorActorId: 'a1',
            amount: euros('45.00'),
            refunded: euros('20.00'),
            remaining: euros('25.00'),
            lastRefundedOn: '2026-03-02',
            accountId: 'c1',
            movement: { id: 'm1' },
            commitment: null,
            plan: [{ dueOn: '2026-03-02', amount: euros('45.00') }],
            nextDue: { dueOn: '2026-03-02', amount: euros('25.00') },
            late: euros('25.00'),
          },
          {
            id: 's2',
            debtorActorId: 'a2',
            amount: euros('30.00'),
            refunded: euros('0.00'),
            remaining: euros('30.00'),
            lastRefundedOn: null,
            accountId: 'c1',
            movement: null,
            commitment: { id: 'e1' },
            plan: [],
            nextDue: null,
            late: null,
          },
        ],
        total: euros('55.00'),
      }
    },
  }
  const byService = await (await claimsReader({}, async () => service))(CONTEXT)
  const byEntry = await (await claimsReader(entry))(CONTEXT)
  assert.deepEqual(byService, [
    {
      id: 's1',
      debtorActorId: 'a1',
      amount: '45.00',
      refunded: '20.00',
      remaining: '25.00',
      lastRefundedOn: '2026-03-02',
      accountId: 'c1',
      movementId: 'm1',
      commitmentId: null,
      plan: [{ dueOn: '2026-03-02', amount: '45.00' }],
      nextDue: { dueOn: '2026-03-02', amount: '25.00' },
      late: '25.00',
    },
    {
      id: 's2',
      debtorActorId: 'a2',
      amount: '30.00',
      refunded: '0.00',
      remaining: '30.00',
      lastRefundedOn: null,
      accountId: 'c1',
      movementId: null,
      commitmentId: 'e1',
      plan: [],
      nextDue: null,
      late: '0.00',
    },
  ])
  assert.deepEqual(byEntry, byService)
})

test('the nets are those of the expenses and of the incomes the analyses count, over the whole window', async () => {
  const rows = { expense: [{ id: 'm1', net: '8.00' }], income: [{ id: 'm2', net: '4.00' }] }
  const reports = {
    flowMovements: async (userId, from, to, kind) => {
      assert.deepEqual([userId, from, to], ['user-1', '2026-01-01', '2026-03-31'])
      return { movements: rows[kind] }
    },
  }
  const nets = await readNets(reports, 'user-1', { from: '2026-01-01', to: '2026-03-31' })
  assert.deepEqual(nets, { m1: '8.00', m2: '4.00' })
})

test('the movements are read to the last page, and only those that something came back on are kept', async () => {
  const movement = (id, figures) => ({
    id,
    amount: euros('12.00'),
    kind: 'expense',
    ghost: false,
    commitmentId: null,
    refundsShareId: null,
    reservesCommitmentId: null,
    refunded: null,
    drawn: null,
    lastRefundedOn: null,
    claimState: null,
    refundsMovementId: null,
    refundsCommitmentId: null,
    shares: [],
    ...figures,
  })
  const share = {
    id: 's1',
    debtorActorId: 'a1',
    amount: euros('6.00'),
    refunded: euros('4.00'),
    state: 'open',
    lastRefundedOn: '2026-03-02',
  }
  const pages = {
    first: {
      movements: [movement('m1'), movement('m2', { drawn: euros('5.00'), commitmentId: 'e1' })],
      next: 'second',
    },
    second: {
      movements: [movement('m3', { refunded: euros('4.00'), claimState: 'open', shares: [share] })],
      next: 'third',
    },
    third: { movements: [movement('m4', { refundsMovementId: 'm3', refundsShareId: 's1' })], next: null },
  }
  const { returned, linked } = await readMovements(
    { movements: async (_, { after = 'first' }) => pages[after] },
    CONTEXT,
  )
  assert.deepEqual(Object.keys(returned), ['m2', 'm3', 'm4'])
  assert.equal(returned.m2.drawn, '5.00')
  assert.equal(returned.m3.refunded, '4.00')
  assert.deepEqual(returned.m3.shares, [{ ...share, amount: '6.00', refunded: '4.00' }])
  assert.deepEqual(Object.keys(linked), ['m2', 'm4'])
  assert.deepEqual(linked.m4, { amount: '12.00', kind: 'expense', ghost: false, share: 's1', funds: null })
})
