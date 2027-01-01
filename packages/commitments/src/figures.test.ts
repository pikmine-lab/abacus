import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CalendarDate } from '@abacus/kernel'
import { monthlyEquivalent, totalsOf } from './figures.ts'
import type { ListedCommitment } from './listing.ts'

test('what one period costs a month: a month is 1/n, a year 1/(12 n), a week 52/(12 n)', () => {
  assert.equal(monthlyEquivalent('13.49', 'EUR', 'month', 1), '13.49')
  assert.equal(monthlyEquivalent('100', 'EUR', 'month', 3), '33.33')
  assert.equal(monthlyEquivalent('240', 'EUR', 'year', 1), '20.00')
  assert.equal(monthlyEquivalent('240', 'EUR', 'year', 2), '10.00')
  assert.equal(monthlyEquivalent('10', 'EUR', 'week', 1), '43.33')
  assert.equal(monthlyEquivalent('10', 'EUR', 'week', 4), '10.83')
})

test('a cost is rounded once and exactly, the half away from zero', () => {
  // As floating-point numbers 0.29 / 2 falls just under 0.145.
  assert.equal(monthlyEquivalent('0.29', 'EUR', 'month', 2), '0.15')
  assert.equal(monthlyEquivalent('0.06', 'EUR', 'year', 1), '0.01')
  assert.equal(monthlyEquivalent('0.01', 'EUR', 'month', 120), '0.00')
})

function listed(over: Partial<ListedCommitment>): ListedCommitment {
  return {
    id: 'id',
    kind: 'subscription',
    direction: 'outgoing',
    label: 'label',
    actorId: null,
    accountId: 'checking',
    targetAccountId: null,
    categoryId: null,
    cardId: null,
    amount: '0.00',
    currency: 'EUR',
    periodUnit: 'month',
    periodCount: 1,
    nextDueOn: '2026-04-01' as CalendarDate,
    judgment: null,
    judgmentNote: null,
    engagedUntil: null,
    installmentsTotal: null,
    totalAmount: null,
    cancelledOn: null,
    settledOn: null,
    nextAccountMove: null,
    amountEur: null,
    monthlyEur: null,
    rate: null,
    progress: null,
    ...over,
  }
}

const plan = (remainingDueEur: string | null) => ({
  paid: 1,
  total: 3,
  paidAmount: '10.00',
  remainingDue: '20.00',
  remainingDueEur,
  nextAmount: '10.00',
})

test('totals add the rounded monthly costs, a year being twelve of them', () => {
  const day = '2026-01-01' as CalendarDate
  assert.deepEqual(
    totalsOf([
      listed({ monthlyEur: '0.10', judgment: 'essential' }),
      listed({ monthlyEur: '0.20', judgment: 'reducible' }),
      listed({ monthlyEur: '33.33', judgment: 'to_cancel' }),
      // No rate was ever stored for its currency.
      listed({ currency: 'CHF', judgment: 'to_cancel' }),
      listed({ kind: 'financing', monthlyEur: '50.00', progress: plan('100.10') }),
      listed({ kind: 'financing', monthlyEur: '5.00', progress: plan(null) }),
      listed({ kind: 'financing', monthlyEur: '70.00', settledOn: day, progress: plan('1.00') }),
      listed({ monthlyEur: '80.00', cancelledOn: day, judgment: 'to_cancel' }),
      listed({ direction: 'incoming', monthlyEur: '2000.01', judgment: 'to_cancel' }),
      listed({ direction: 'incoming', monthlyEur: '9.00', cancelledOn: day }),
      listed({ kind: 'investment_plan', monthlyEur: '150.00' }),
      listed({ kind: 'investment_plan', monthlyEur: '8.00', cancelledOn: day }),
    ]),
    {
      monthlyCost: '88.63',
      yearlyCost: '1063.56',
      subscriptions: '33.63',
      financings: '55.00',
      remainingDue: '100.10',
      savable: '33.53',
      monthlyIncome: '2000.01',
      yearlyIncome: '24000.12',
      monthlyInvested: '150.00',
      yearlyInvested: '1800.00',
    },
  )
})

test('totals of nothing are zeros', () => {
  assert.deepEqual(new Set(Object.values(totalsOf([]))), new Set(['0.00']))
})
