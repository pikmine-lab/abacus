import assert from 'node:assert/strict'
import { test } from 'node:test'
import { massesOf, natureOf } from './masses.ts'
import type { AssetNature } from './vocabulary.ts'

const line = (
  assetId: string,
  nature: AssetNature,
  costBasis: string,
  value: string | null = null,
  gain: string | null = null,
) => ({
  accountId: 'account',
  assetId,
  nature,
  quantity: '1.00000000',
  averageCost: `${costBasis}000000`,
  costBasis,
  value,
  gain,
})

test('a mass adds up the lines of its nature, the biggest mass first', () => {
  const [bond, big, small] = [
    line('bond', 'bond', '80.00', '90.00', '10.00'),
    line('big', 'fund', '100.10', '1000.20', '900.10'),
    line('small', 'fund', '50.20', '40.10', '-10.10'),
  ]
  assert.deepEqual(massesOf([bond, big, small]), [
    {
      nature: 'fund',
      // In the order they came in.
      positions: [big, small],
      value: '1040.30',
      costBasis: '150.30',
      gain: '890.00',
      unpriced: 0,
    },
    { nature: 'bond', positions: [bond], value: '90.00', costBasis: '80.00', gain: '10.00', unpriced: 0 },
  ])
})

test('a mass with a line that has no price has no gain, and says how many it misses', () => {
  const [mass] = massesOf([
    line('a', 'equity', '10.00', '12.00', '2.00'),
    line('b', 'equity', '30.00'),
    line('c', 'equity', '5.00'),
  ])
  assert.ok(mass)
  const { value, costBasis, gain, unpriced } = mass
  assert.deepEqual(
    { value, costBasis, gain, unpriced },
    {
      value: '12.00',
      costBasis: '45.00',
      gain: null,
      unpriced: 2,
    },
  )
})

test('masses worth the same keep the order of their first line, one without a price comes last', () => {
  const masses = massesOf([
    line('a', 'other', '10.00'),
    line('b', 'fund', '10.00', '5.00', '-5.00'),
    line('c', 'equity', '10.00', '5.00', '-5.00'),
  ])
  assert.deepEqual(
    masses.map(({ nature, value }) => [nature, value]),
    [
      ['fund', '5.00'],
      ['equity', '5.00'],
      ['other', '0.00'],
    ],
  )
  assert.deepEqual(massesOf([]), [])
})

test('an instrument answers for what its source types, the declaration for the rest', () => {
  assert.equal(natureOf('equity', null), 'equity')
  assert.equal(natureOf('fund', 'bond'), 'fund')
  assert.equal(natureOf('crypto', null), 'crypto')
  // Quoted, and its source has not said what it is.
  assert.equal(natureOf('security', null), 'other')
  assert.equal(natureOf('security', 'bond'), 'bond')
  assert.equal(natureOf(null, 'real_estate'), 'real_estate')
  assert.equal(natureOf(null, null), 'other')
})
