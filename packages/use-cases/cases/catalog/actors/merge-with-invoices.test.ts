import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

const source = {
  url: 'https://www.legifrance.gouv.fr/codes/article_lc/LEGIARTI000041234567',
  readOn: '2026-06-01',
}

// A client declared twice: the duplicate carries a paid invoice and one that
// still waits. Both go to the client kept, with the payment, and no total moves.
useCase('catalog.actor.merge-with-invoices', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte pro', opening: eur('1000.00') })
  await arrange.createActivity({ name: 'Conseil', startedOn: '2026-01-01', accounts: ['Compte pro'] })
  await arrange.createLevy({
    activity: 'Conseil',
    name: 'Cotisations sociales',
    kind: 'social',
    validFrom: '2026-01-01',
    rate: '20',
    period: 'month',
    source,
  })
  await arrange.createActor('Atelier Durand')
  const invoice = { activity: 'Conseil', client: 'Atelier Durant', dueOn: '2026-07-04', vatRate: '20' }
  await arrange.declareInvoice({
    ...invoice,
    reference: 'F-2026-001',
    issuedOn: '2026-05-04',
    base: eur('1000.00'),
  })
  await arrange.declareInvoice({
    ...invoice,
    reference: 'F-2026-002',
    issuedOn: '2026-06-01',
    base: eur('500.00'),
  })
  await arrange.settleInvoice({ reference: 'F-2026-001', account: 'Compte pro', on: '2026-06-10' })
  const totals = await act.readStatement('Conseil', 2026)
  assert.deepEqual(totals.revenue, eur('1000.00'))

  await act.mergeActors({ keep: 'Atelier Durand', absorb: 'Atelier Durant' })

  assert.deepEqual(await act.readInvoice('F-2026-001'), {
    client: 'Atelier Durand',
    issuedOn: '2026-05-04',
    base: eur('1000.00'),
    vat: eur('200.00'),
    receivable: eur('1200.00'),
    state: 'paid',
  })
  assert.deepEqual(await act.readInvoice('F-2026-002'), {
    client: 'Atelier Durand',
    issuedOn: '2026-06-01',
    base: eur('500.00'),
    vat: eur('100.00'),
    receivable: eur('600.00'),
    state: 'pending',
  })
  assert.deepEqual(await act.readFlows({ kind: 'income', by: 'actor', month: '2026-06' }), [
    { label: 'Atelier Durand', amount: eur('1200.00') },
  ])
  assert.deepEqual(await act.readStatement('Conseil', 2026), totals)
  assert.deepEqual(await act.readAccountBalance('Compte pro'), eur('2200.00'))

  // What is left to pay is paid by the client kept.
  await act.settleInvoice({ reference: 'F-2026-002', account: 'Compte pro', on: '2026-06-15' })
  assert.equal((await act.readInvoice('F-2026-002')).state, 'paid')
  assert.deepEqual(await act.readFlows({ kind: 'income', by: 'actor', month: '2026-06' }), [
    { label: 'Atelier Durand', amount: eur('1800.00') },
  ])
})
