import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Engaged } from '@abacus/commitments'
import type { CalendarDate } from '@abacus/kernel'
import type { SettledMovement } from '@abacus/ledger'
import type { PaidOccurrence } from './attribution.ts'
import { type NetInput, netFrom } from './net.ts'

const day = (text: string) => text as CalendarDate

/** What moved, in the order it was entered: the amount, the day, and what sets it apart. */
type Moved = [id: string, amount: string, on: string, over?: Partial<SettledMovement>]

/** The movements as the ledger gives them: by day of payment, then by entry. */
function settled(entered: readonly Moved[]): SettledMovement[] {
  const rows = entered.map(([id, amount, on, over = {}]) => ({
    id,
    kind: 'expense' as const,
    amount,
    ghost: false,
    happenedOn: day(on),
    paidOn: day(on),
    ...over,
  }))
  const landed = rows.toSorted((a, b) =>
    a.happenedOn < b.happenedOn ? -1 : a.happenedOn > b.happenedOn ? 1 : 0,
  )
  return rows
    .map((row) => ({ ...row, landed: landed.indexOf(row) + 1 }))
    .toSorted((a, b) => (a.paidOn < b.paidOn ? -1 : a.paidOn > b.paidOn ? 1 : 0))
}

const INCOME = { kind: 'income' } as const
const GHOST_INCOME = { kind: 'income', ghost: true } as const

/** A purchase in installments, `paid` naming the movements by their place in the contract. */
function purchase(totalAmount: string, paid: string[], endedOn: string | null = null): Engaged {
  return {
    id: 'purchase',
    kind: 'financing',
    direction: 'outgoing',
    totalAmount,
    endedOn: endedOn === null ? null : day(endedOn),
    occurrences: paid.flatMap((movementId, index) =>
      movementId === '' ? [] : [{ movementId, position: index + 1 }],
    ),
  }
}

function subscription(paid: string[], endedOn: string | null = null): Engaged {
  return {
    id: 'subscription',
    kind: 'subscription',
    direction: 'outgoing',
    totalAmount: null,
    endedOn: endedOn === null ? null : day(endedOn),
    occurrences: paid.map((movementId) => ({ movementId, position: null })),
  }
}

function given(over: {
  engaged?: Engaged
  moved: Moved[]
  shares?: NetInput['shares']
  /** What each income pays back, or feeds. */
  refunds?: Record<string, string>
  fundings?: string[]
}): NetInput {
  const { engaged, moved, shares = [], refunds = {}, fundings = [] } = over
  return {
    shares,
    refunds: Object.entries(refunds).map(([movementId, shareId]) => ({ movementId, shareId })),
    fundings: fundings.map((movementId) => ({ movementId, commitmentId: engaged!.id })),
    engaged: new Map(engaged ? [[engaged.id, engaged]] : []),
    movements: settled(moved),
  }
}

const onTotal = (amount: string, id = 'claim') => ({
  id,
  movementId: null,
  commitmentId: 'purchase',
  perOccurrence: false,
  amount,
})
const onExpense = (movementId: string, amount: string, id = `share of ${movementId}`) => ({
  id,
  movementId,
  commitmentId: null,
  perOccurrence: false,
  amount,
})

/** What each of these movements costs once what came back is taken off. */
function costs(input: NetInput, ids: string[], order?: Parameters<typeof netFrom>[1]): string[] {
  const { byMovement } = netFrom(input, order)
  return ids.map((id) => {
    const { amount } = input.movements.find((m) => m.id === id)!
    return (Number(amount) - Number(byMovement.get(id)?.refunded ?? 0)).toFixed(2)
  })
}

const byContract = <T extends PaidOccurrence>(paid: readonly T[]) =>
  paid.toSorted((a, b) => a.position! - b.position!)

// 180 € in three times 60 €, the contract listing March, January, April.
const MARCH: Moved = ['march', '60.00', '2026-03-10']
const JANUARY: Moved = ['january', '60.00', '2026-01-10']
const APRIL: Moved = ['april', '60.00', '2026-04-10']

test('money received ahead covers a purchase in the order it is paid, and no past net moves', () => {
  const ahead: Moved = ['ahead', '70.00', '2025-12-20', INCOME]
  const after = (paid: string[], moved: Moved[]) =>
    given({ engaged: purchase('180.00', paid), moved: [ahead, ...moved], fundings: ['ahead'] })
  const first = after(['', 'january', ''], [JANUARY])
  const second = after(['march', 'january', ''], [JANUARY, MARCH])
  const third = after(['march', 'january', 'april'], [JANUARY, MARCH, APRIL])

  // 70 in hand: 60 for January, the 10 left for March, nothing for April.
  assert.deepEqual(costs(first, ['january']), ['0.00'])
  assert.deepEqual(costs(second, ['january', 'march']), ['0.00', '50.00'])
  assert.deepEqual(costs(third, ['january', 'march', 'april']), ['0.00', '50.00', '60.00'])

  // The order is the one it is given: by place in the contract, paying March moves January.
  assert.deepEqual(costs(first, ['january'], byContract), ['0.00'])
  assert.deepEqual(costs(second, ['january', 'march'], byContract), ['50.00', '0.00'])
})

test('what someone paid back of the total goes to the installments in the order they were paid', () => {
  // Half of the total is owed, so 30 of each installment, and 30 came back in all.
  const input = given({
    engaged: purchase('180.00', ['march', 'january', 'april']),
    moved: [JANUARY, MARCH, APRIL, ['back', '30.00', '2026-01-15', INCOME]],
    shares: [onTotal('90.00')],
    refunds: { back: 'claim' },
  })
  assert.deepEqual(costs(input, ['january', 'march', 'april']), ['30.00', '60.00', '60.00'])
  assert.deepEqual(netFrom(input).coverages.get('purchase'), {
    covered: '30.00',
    ahead: '0.00',
    refunds: { covered: '30.00', ahead: '0.00' },
  })
})

test('each installment is rounded once, from what was exactly attributed before it', () => {
  // Half of 33.33 is 16.665. Taken rounded, the first two would leave 16.66 for the third.
  const input = given({
    engaged: purchase('100.00', ['first', 'second', 'third'], '2026-03-10'),
    moved: [
      ['first', '33.33', '2026-01-10'],
      ['second', '33.33', '2026-02-10'],
      ['third', '33.34', '2026-03-10'],
      ['back', '50.00', '2026-03-15', INCOME],
    ],
    shares: [onTotal('50.00')],
    refunds: { back: 'claim' },
  })
  const { byMovement, coverages } = netFrom(input)
  assert.deepEqual(
    ['first', 'second', 'third'].map((id) => byMovement.get(id)?.onTotal),
    ['16.67', '16.67', '16.67'],
  )
  // A cent more than what came back: nothing is ahead, never less.
  assert.deepEqual(coverages.get('purchase')?.refunds, { covered: '50.01', ahead: '0.00' })
})

test('several people owing the total count together, and an installment turned into an income keeps its part', () => {
  const input = given({
    engaged: purchase('180.00', ['january', 'march', 'april']),
    moved: [
      ['january', '60.00', '2026-01-10', INCOME],
      MARCH,
      APRIL,
      ['back', '40.00', '2026-01-15', INCOME],
      ['more', '30.00', '2026-01-16', INCOME],
    ],
    shares: [onTotal('60.00', 'lea'), onTotal('30.00', 'tom')],
    refunds: { back: 'lea', more: 'tom' },
  })
  const { byMovement } = netFrom(input)
  // 30 of each installment is owed, and 70 came back.
  assert.deepEqual(
    ['january', 'march', 'april'].map((id) => byMovement.get(id)?.onTotal),
    ['30.00', '30.00', '10.00'],
  )
})

test('a share of an expense brings back what was refunded on it, all shares together, and the last day', () => {
  const input = given({
    moved: [
      ['dinner', '90.00', '2026-01-10'],
      ['lunch', '20.00', '2026-01-11'],
      ['late', '12.50', '2026-02-20', INCOME],
      ['early', '30.00', '2026-01-12', INCOME],
    ],
    shares: [
      onExpense('dinner', '30.00', 'lea'),
      onExpense('dinner', '30.00', 'tom'),
      onExpense('lunch', '10.00'),
    ],
    refunds: { late: 'tom', early: 'lea' },
  })
  const { byMovement, reserves, coverages, releases } = netFrom(input)
  assert.deepEqual(
    [...byMovement],
    [
      [
        'dinner',
        {
          refunded: '42.50',
          counted: '42.50',
          ofShares: '42.50',
          onTotal: null,
          lastRefundedOn: '2026-02-20',
          drawn: null,
        },
      ],
    ],
    'a share nothing came back on says nothing of its expense',
  )
  assert.deepEqual([reserves.size, coverages.size, releases.length], [0, 0, 0])
})

test('a month draws on the money that had arrived by its day, and a top-up covers no month before it', () => {
  const input = given({
    engaged: subscription(['january', 'february', 'march']),
    moved: [
      ['january', '10.00', '2026-01-05'],
      ['february', '10.00', '2026-02-05'],
      ['march', '10.00', '2026-03-05'],
      ['gift', '12.00', '2026-01-05', INCOME],
      ['top-up', '30.00', '2026-02-06', INCOME],
    ],
    fundings: ['gift', 'top-up'],
  })
  const { byMovement, reserves, coverages } = netFrom(input)
  assert.deepEqual(
    ['january', 'february', 'march'].map((id) => byMovement.get(id)?.drawn),
    ['10.00', '2.00', '10.00'],
  )
  assert.deepEqual(reserves.get('subscription'), {
    received: '42.00',
    drawn: '22.00',
    remaining: '20.00',
    releasedOn: null,
  })
  assert.equal(coverages.size, 0, 'only a financing says what covers its installments')
})

test('a purchase on a deferred card draws on what had arrived the day it was made, not debited', () => {
  const input = given({
    engaged: subscription(['bought']),
    moved: [
      ['bought', '10.00', '2026-02-05', { paidOn: day('2026-01-10') }],
      ['gift', '10.00', '2026-01-20', INCOME],
    ],
    fundings: ['gift'],
  })
  assert.equal(netFrom(input).byMovement.size, 0)
})

test('a month draws only what its own refund leaves, and the rest goes back to the reserve', () => {
  const input = given({
    engaged: subscription(['january', 'february']),
    moved: [
      ['january', '10.00', '2026-01-05'],
      ['february', '10.00', '2026-02-05'],
      ['gift', '12.00', '2026-01-01', INCOME],
      ['back', '5.00', '2026-01-20', INCOME],
    ],
    shares: [onExpense('january', '5.00')],
    refunds: { back: 'share of january' },
    fundings: ['gift'],
  })
  const { byMovement } = netFrom(input)
  assert.deepEqual(byMovement.get('january'), {
    refunded: '10.00',
    counted: '10.00',
    ofShares: '5.00',
    onTotal: null,
    lastRefundedOn: '2026-01-20',
    drawn: '5.00',
  })
  assert.equal(byMovement.get('february')?.drawn, '7.00')
})

test('money left out of the analyses covers what the list shows, and nothing of what they count', () => {
  const input = given({
    engaged: subscription(['january', 'february']),
    moved: [
      ['january', '10.00', '2026-01-05'],
      ['february', '10.00', '2026-02-05'],
      ['hidden', '10.00', '2026-01-01', GHOST_INCOME],
      ['gift', '4.00', '2026-01-02', INCOME],
      ['back', '5.00', '2026-02-20', GHOST_INCOME],
    ],
    shares: [onExpense('february', '5.00')],
    refunds: { back: 'share of february' },
    fundings: ['hidden', 'gift'],
  })
  const { byMovement, reserves } = netFrom(input)
  const read = (id: string) => {
    const { refunded, counted, ofShares, drawn } = byMovement.get(id)!
    return { refunded, counted, ofShares, drawn }
  }
  // 14 in hand with the ghost, 4 without: each account is drawn on its own.
  assert.deepEqual(read('january'), { refunded: '10.00', counted: '4.00', ofShares: null, drawn: '10.00' })
  assert.deepEqual(read('february'), { refunded: '9.00', counted: '0.00', ofShares: '5.00', drawn: '4.00' })
  assert.equal(reserves.get('subscription')?.received, '14.00')
})

test('what is left once it ends goes back to the latest money received, none to what was all drawn', () => {
  const ended = (endedOn: string | null) =>
    given({
      engaged: subscription(['january'], endedOn),
      moved: [
        ['january', '15.00', '2026-01-10'],
        ['first', '10.00', '2026-01-01', INCOME],
        ['second', '10.00', '2026-01-02', INCOME],
        // Entered last, the same day.
        ['third', '10.00', '2026-01-02', INCOME],
      ],
      fundings: ['third', 'first', 'second'],
    })
  assert.deepEqual(netFrom(ended('2026-02-15')).releases, [
    { movementId: 'third', releasedOn: '2026-02-15', released: '10.00' },
    { movementId: 'second', releasedOn: '2026-02-15', released: '5.00' },
  ])
  assert.deepEqual(netFrom(ended(null)).releases, [])
})

test('a purchase says what covers its installments, and what waits for the next ones until it is paid off', () => {
  const moved: Moved[] = [
    ['january', '60.00', '2026-01-10'],
    ['march', '60.00', '2026-03-10'],
    // After every installment: a purchase draws on all of its reserve.
    ['gift', '100.00', '2026-05-01', INCOME],
    ['back', '50.00', '2026-05-02', INCOME],
  ]
  const claim = { shares: [onTotal('60.00')], refunds: { back: 'claim' } }
  const running = purchase('180.00', ['january', 'march', ''])
  // A third is owed: 20 of each installment, and the reserve covers the 40 left of each.
  assert.deepEqual(
    netFrom(given({ engaged: running, moved, fundings: ['gift'], ...claim })).coverages.get('purchase'),
    {
      covered: '120.00',
      ahead: '30.00',
      refunds: { covered: '40.00', ahead: '10.00' },
    },
  )
  const paidOff = given({
    engaged: purchase('80.00', ['january', 'march'], '2026-03-10'),
    moved: moved.map(([id, amount, ...rest]) => [id, amount === '60.00' ? '40.00' : amount, ...rest]),
    fundings: ['gift'],
  })
  assert.deepEqual(netFrom(paidOff).coverages.get('purchase'), {
    covered: '80.00',
    ahead: '0.00',
    refunds: null,
  })
  assert.deepEqual(netFrom(paidOff).releases, [
    { movementId: 'gift', releasedOn: '2026-03-10', released: '20.00' },
  ])
  assert.equal(netFrom(given({ engaged: running, moved })).coverages.size, 0)
})

test('a claim on the total takes no part of a payment that settles no installment, and a rule per occurrence is no claim', () => {
  const engaged = purchase('120.00', ['january', 'march'])
  engaged.occurrences.push({ movementId: 'fee', position: null })
  const rule = { ...onTotal('30.00', 'rule'), perOccurrence: true }
  const moved: Moved[] = [
    ['fee', '10.00', '2026-01-05'],
    JANUARY,
    MARCH,
    ['back', '60.00', '2026-01-15', INCOME],
  ]
  const claimed = netFrom(
    given({ engaged, moved, shares: [onTotal('60.00'), rule], refunds: { back: 'claim' } }),
  )
  assert.deepEqual(
    [...claimed.byMovement].map(([id, { onTotal }]) => [id, onTotal]),
    [
      ['january', '30.00'],
      ['march', '30.00'],
    ],
  )
  const ruled = netFrom(given({ engaged, moved, shares: [rule] }))
  assert.deepEqual([ruled.byMovement.size, ruled.coverages.size], [0, 0])
})

test('a payment that became an income draws nothing, and a movement that was not read counts for nothing', () => {
  const input = given({
    engaged: subscription(['january', 'february', 'unread']),
    moved: [
      ['january', '10.00', '2026-01-05', INCOME],
      ['february', '10.00', '2026-02-05'],
      ['gift', '15.00', '2026-01-01', INCOME],
    ],
    shares: [onExpense('february', '5.00')],
    refunds: { 'unread refund': 'share of february' },
    fundings: ['gift', 'unread gift'],
  })
  const { byMovement, reserves } = netFrom(input)
  assert.deepEqual([...byMovement.keys()], ['february'])
  assert.equal(byMovement.get('february')?.refunded, '10.00')
  assert.equal(reserves.get('subscription')?.received, '15.00')
})
