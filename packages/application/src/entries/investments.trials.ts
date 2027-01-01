import type { Trials } from './trials.ts'

export const investmentTrials: Trials = {
  'asset.declare': () => ({ name: 'Garage', nature: 'real_estate' }),
  'asset.rename': ({ asset }) => ({ id: asset, name: 'World fund' }),
  'asset.set-price': ({ asset }) => ({ id: asset, price: '12.5', on: '2026-01-20' }),
  'asset.unfollow': ({ followed }) => ({ id: followed }),
  'operation.record': ({ investment, asset }) => ({
    operations: [
      {
        accountId: investment,
        asset: { id: asset },
        type: 'buy',
        quantity: '2',
        amount: '25',
        operatedOn: '2026-01-20',
        note: 'First one',
      },
    ],
  }),
  'operation.correct': ({ operation, investment }) => ({
    id: operation,
    accountId: investment,
    amount: '3',
    operatedOn: '2026-01-16',
    note: 'Yearly fee',
  }),
  'operation.delete': ({ operation }) => ({ id: operation }),
}
