import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

const AMOUNT = '7351.89'
const LABEL = 'Quillembourg'
const ACTOR = 'Zephyrinou'

useCase(
  'identity.privacy.logs',
  async ({ arrange, act }) => {
    await arrange.createAccount({ name: 'Compte courant', opening: eur('20000.00') })
    await act.declareExpense({
      account: 'Compte courant',
      amount: eur(AMOUNT),
      payee: ACTOR,
      on: '2026-06-10',
    })
    await act.createSubscription({
      label: LABEL,
      payee: ACTOR,
      account: 'Compte courant',
      amount: eur(AMOUNT),
      firstDueOn: '2026-07-05',
    })
    assert.equal((await act.readCommitment(LABEL)).amount.amount, AMOUNT)
    assert.deepEqual(await act.readMovementCounterparties(), [ACTOR])
    // Refused, as the name is taken: a refusal is what a log is most tempted to quote.
    await assert.rejects(act.createActor(ACTOR))
  },
  { traced: [AMOUNT, LABEL, ACTOR] },
)
