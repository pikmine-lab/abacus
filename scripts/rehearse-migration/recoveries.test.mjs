import assert from 'node:assert/strict'
import { test } from 'node:test'
import { claimsReader, readReturned } from './recoveries.mjs'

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
  assert.equal(byService.length, 2)
  assert.deepEqual(byEntry, byService)
})

test('the movements are read to the last page, and only those that something came back on are kept', async () => {
  const movement = (id, figures) => ({
    id,
    refunded: null,
    drawn: null,
    lastRefundedOn: null,
    claimState: null,
    refundsMovementId: null,
    refundsCommitmentId: null,
    shares: [],
    ...figures,
  })
  const pages = {
    first: { movements: [movement('m1'), movement('m2', { drawn: euros('5.00') })], next: 'second' },
    second: { movements: [movement('m3', { refunded: euros('0.00') })], next: 'third' },
    third: { movements: [movement('m4', { refundsMovementId: 'm3' })], next: null },
  }
  const returned = await readReturned({ movements: async (_, { after = 'first' }) => pages[after] }, CONTEXT)
  assert.deepEqual(Object.keys(returned), ['m2', 'm3', 'm4'])
  assert.equal(returned.m2.drawn, '5.00')
  assert.equal(returned.m3.refunded, '0.00')
})
