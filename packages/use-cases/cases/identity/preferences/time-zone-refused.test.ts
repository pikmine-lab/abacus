import assert from 'node:assert/strict'
import { useCase } from '../../../src/play.ts'

useCase('identity.preferences.time-zone-refused', async ({ arrange, act }) => {
  await arrange.setTimeZonePreference('Europe/Madrid')
  for (const entered of ['Mars/Olympus', 'UTC+2', '']) {
    assert.equal(await act.setTimeZonePreference(entered), 'invalid_time_zone', entered)
    assert.equal((await act.readPreferences()).timeZone, 'Europe/Madrid', entered)
  }
})
