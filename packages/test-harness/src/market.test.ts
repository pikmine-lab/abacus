import assert from 'node:assert/strict'
import { test } from 'node:test'
import { globalSetup, globalTeardown } from './market.ts'

test('the global setup points both market addresses at a local market, and the teardown stops it', async () => {
  const saved = { yahoo: process.env.ABACUS_MARKET_YAHOO_URL, gecko: process.env.ABACUS_MARKET_COINGECKO_URL }
  try {
    await globalSetup()
    const yahoo = process.env.ABACUS_MARKET_YAHOO_URL ?? ''
    const gecko = process.env.ABACUS_MARKET_COINGECKO_URL ?? ''
    assert.match(yahoo, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.match(gecko, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal((await fetch(`${yahoo}/v8/finance/chart/ACME?range=1d`)).status, 200)
    assert.equal((await fetch(`${gecko}/api/v3/search?query=bitcoin`)).status, 200)
    await globalTeardown()
    await assert.rejects(fetch(`${yahoo}/v8/finance/chart/ACME?range=1d`))
  } finally {
    process.env.ABACUS_MARKET_YAHOO_URL = saved.yahoo
    process.env.ABACUS_MARKET_COINGECKO_URL = saved.gecko
    if (saved.yahoo === undefined) delete process.env.ABACUS_MARKET_YAHOO_URL
    if (saved.gecko === undefined) delete process.env.ABACUS_MARKET_COINGECKO_URL
  }
})
