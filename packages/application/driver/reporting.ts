import { activityAlerts } from '@abacus/core/services/activityAlerts'
import { holdingsValue } from '@abacus/core/services/investments'
import { spendingBreakdown, spendingByCategoryGroup } from '@abacus/core/services/reports'
import { eur, type Steps } from '@abacus/use-case-language'
import {
  accounts,
  commitments,
  contextFor,
  preferences,
  Refusal,
  setLanguage,
  setRankingView,
  setReading,
  setTimeZone,
} from '../src/index.ts'
import type { PreparationContext } from './context.ts'
import { monthBounds } from './ledger.ts'

const money = (value: string | number) => eur(Number(value).toFixed(2))

export function reportingSteps({ user }: PreparationContext): Partial<Steps> {
  return {
    async readFlows({ kind, by, month }) {
      const { from, to } = monthBounds(month)
      const { reading } = await preferences(await contextFor(user.id), {})
      const rows =
        by === 'categoryGroup'
          ? await spendingByCategoryGroup(user.id, from, to, kind, reading)
          : await spendingBreakdown(user.id, from, to, by, kind, reading)
      return rows.map((r) => ({ label: r.label, amount: money(kind === 'expense' ? r.net : r.gross) }))
    },
    async readWealth() {
      const balances = (await accounts(await contextFor(user.id), {})).reduce(
        (sum, a) => sum + Number(a.balance.amount),
        0,
      )
      return money(balances + (await holdingsValue(user.id)).value)
    },
    async readCommittedMonthlyCost() {
      return (await commitments(await contextFor(user.id), {})).totals.monthlyCost
    },
    async readOccurrencesToConfirm() {
      const { pending } = await commitments(await contextFor(user.id), {})
      return pending.filter((p) => !p.ahead).length
    },
    async readThresholdAlerts() {
      return (await activityAlerts(user.id)).flatMap(
        ({ kind, subject }): { about: string; state: 'crossed' | 'near' }[] =>
          kind === 'threshold_crossed'
            ? [{ about: subject, state: 'crossed' }]
            : kind === 'threshold_near'
              ? [{ about: subject, state: 'near' }]
              : [],
      )
    },
    async readPreferences() {
      return preferences(await contextFor(user.id), {})
    },
    async setReadingPreference(reading) {
      await setReading(await contextFor(user.id), { reading })
    },
    async setRankingViewPreference(rankingView) {
      await setRankingView(await contextFor(user.id), { rankingView })
    },
    async setLanguagePreference(language) {
      await setLanguage(await contextFor(user.id), { language })
    },
    async setTimeZonePreference(timeZone) {
      try {
        await setTimeZone(await contextFor(user.id), { timeZone })
        return null
      } catch (error) {
        if (error instanceof Refusal) return error.code
        throw error
      }
    },
  }
}
