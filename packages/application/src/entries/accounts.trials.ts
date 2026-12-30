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
  'wealth.change': () => ({ from: '2026-01-01', to: '2026-01-31' }),
  'card.create': ({ account }) => ({
    name: 'Gold',
    accountId: account,
    expiryMonth: '2099-01',
    debitMode: 'immediate',
  }),
  'card.edit': ({ card }) => ({ id: card, name: 'Green' }),
  'card.delete': ({ card }) => ({ id: card }),
  'card-statement.validate': ({ statement }) => ({ id: statement, debitedOn: '2026-02-04' }),
  'card-statement.undo': ({ statement }) => ({ id: statement }),
  cards: () => ({}),
  'card-statements': ({ card }) => ({ cardId: card }),
}
