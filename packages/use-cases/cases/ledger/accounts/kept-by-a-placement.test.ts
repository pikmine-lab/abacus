import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// A scheduled placement buys on the account it feeds: while it does, and once stopped,
// that account stays one for placements.
useCase('ledger.account.kept-by-a-placement', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  await arrange.createInvestmentAccount({ name: 'PEA', opening: eur('500.00'), openedOn: '2026-05-01' })
  await arrange.followUnquotedAsset({ name: 'Fonds Monde', nature: 'fund' })
  await arrange.createInvestmentPlan({
    label: 'Versement Fonds Monde',
    from: 'Compte courant',
    to: 'PEA',
    asset: 'Fonds Monde',
    amount: eur('200.00'),
    firstDueOn: '2026-07-10',
  })
  await arrange.endCommitment('Versement Fonds Monde')
  assert.equal(await act.proposeAccountNature({ account: 'PEA', nature: 'savings' }), 'account_has_plans')
  assert.deepEqual(
    (await act.readInvestmentAccounts()).map(({ account }) => account),
    ['PEA'],
  )
})
