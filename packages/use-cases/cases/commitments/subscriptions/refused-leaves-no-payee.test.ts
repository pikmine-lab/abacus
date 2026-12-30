import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

// No market gives a rate for this currency, so the subscription cannot be
// written: whom it was to pay, nobody known yet, is not kept either.
useCase('commitments.subscription.refused-leaves-no-payee', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Compte courant', opening: eur('1000.00') })
  const subscribe = (amount: ReturnType<typeof eur>) =>
    act.createSubscription({
      label: 'Forfait de ski',
      payee: 'Remontées du Lac',
      account: 'Compte courant',
      amount,
      firstDueOn: '2026-07-05',
    })

  await assert.rejects(subscribe({ amount: '40.00', currency: 'CHF' }))
  assert.deepEqual(await act.readActors(), [])
  assert.deepEqual(await act.readRunningCommitments(), [])

  await subscribe(eur('40.00'))
  assert.deepEqual(
    (await act.readActors()).map(({ name }) => name),
    ['Remontées du Lac'],
  )
})
