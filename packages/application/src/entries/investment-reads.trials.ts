import type { Trials } from './trials.ts'

export const investmentReadTrials: Trials = {
  portfolio: () => ({ sort: { field: 'name', direction: 'asc' } }),
  'portfolio.history': () => ({ from: '2026-01-01', to: '2026-01-31', days: true }),
  assets: () => ({}),
  'asset.price-history': ({ asset }) => ({ id: asset }),
  // An id of someone else selects nothing here, as one that does not exist: nothing refuses it.
  operations: () => ({ limit: 1 }),
}
