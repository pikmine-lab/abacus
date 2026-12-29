import assert from 'node:assert/strict'
import { useCase } from '../../../src/play.ts'

useCase(
  'identity.auth.sign-up-time-zone',
  async ({ act }) => {
    // The account the case starts with was created without a browser: it follows the instance.
    assert.equal((await act.readPreferences()).timeZone, 'Europe/Berlin')
    await act.signUp({
      name: 'Alix',
      email: `alix-${Date.now()}@example.test`,
      password: 'un-mot-de-passe-long',
      browserTimeZone: 'Pacific/Auckland',
    })
    assert.equal((await act.readPreferences()).timeZone, 'Pacific/Auckland')
  },
  { gesture: 'auth.sign-up' },
)
