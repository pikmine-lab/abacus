import type { Trials } from './trials.ts'

export const accountTrials: Trials = {
  'account.create': () => ({ name: 'Savings', behavior: 'savings' }),
  'account.edit': ({ account }) => ({ id: account, name: 'Household' }),
  'account.close': ({ account }) => ({ id: account }),
  'account.reopen': ({ account }) => ({ id: account }),
  'category.create': () => ({ name: 'Travel' }),
  'category.edit': ({ category }) => ({ id: category, name: 'Groceries' }),
  categories: () => ({}),
  accounts: () => ({}),
  'account.daily-balance': ({ account }) => ({ accountId: account }),
}
