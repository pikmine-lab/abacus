import assert from 'node:assert/strict'
import { useCase } from '../../../src/play.ts'

// One instrument is one holding: declared again under another name, it is the one
// already there that answers, under the name it has.
useCase('investments.asset.one-instrument-one-holding', async ({ arrange, act }) => {
  await arrange.createInvestmentAccount({ name: 'PEA' })
  const fund = { query: 'amundi world', ticker: 'WRLD.PA' }
  await arrange.followInstrument({ ...fund, as: 'Amundi World' })
  await act.followInstrument({ ...fund, as: 'MSCI Monde' })
  assert.deepEqual(
    (await act.readFollowedAssets()).map((asset) => asset.name),
    ['Amundi World'],
  )
})
