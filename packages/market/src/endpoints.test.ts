import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coinGeckoUrl, yahooUrl } from './endpoints.ts'

function withEnv(name: string, value: string | undefined, read: () => string): string {
  const saved = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    return read()
  } finally {
    if (saved === undefined) delete process.env[name]
    else process.env[name] = saved
  }
}

test('the market addresses are the real sources when nothing overrides them', () => {
  assert.equal(withEnv('ABACUS_MARKET_YAHOO_URL', undefined, yahooUrl), 'https://query1.finance.yahoo.com')
  assert.equal(withEnv('ABACUS_MARKET_COINGECKO_URL', undefined, coinGeckoUrl), 'https://api.coingecko.com')
})

test('the market addresses are read from the environment at each call', () => {
  assert.equal(withEnv('ABACUS_MARKET_YAHOO_URL', 'http://127.0.0.1:1', yahooUrl), 'http://127.0.0.1:1')
  assert.equal(
    withEnv('ABACUS_MARKET_COINGECKO_URL', 'http://127.0.0.1:2', coinGeckoUrl),
    'http://127.0.0.1:2',
  )
})
