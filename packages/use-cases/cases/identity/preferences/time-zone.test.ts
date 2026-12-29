import assert from 'node:assert/strict'
import { eur } from '@abacus/use-case-language'
import { useCase } from '../../../src/play.ts'

useCase('identity.preferences.time-zone', async ({ arrange, act }) => {
  await arrange.createAccount({ name: 'Livret ancien', opening: eur('0.00') })
  for (const timeZone of ['Europe/Madrid', 'UTC', 'Pacific/Kiritimati']) {
    assert.equal(await act.setTimeZonePreference(timeZone), null)
    assert.deepEqual(await act.readPreferences(), {
      reading: 'cash',
      rankingView: 'strip',
      language: null,
      timeZone,
    })
  }
  // The last one is a day ahead of the suite, and what happens there is dated on it.
  await act.closeAccount('Livret ancien')
  assert.equal((await act.readAccount('Livret ancien')).closedOn, '2026-06-16')
})
