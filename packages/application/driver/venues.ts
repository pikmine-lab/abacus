import { contextFor, instrumentVenues, searchInstruments } from '@abacus/application'
import type { Steps } from '@abacus/use-case-language'
import type { PreparationContext } from './context.ts'

export function venuesSteps({ user }: PreparationContext): Partial<Steps> {
  return {
    async readVenuesOf(query) {
      const context = await contextFor(user.id)
      const [fund] = await searchInstruments(context, { query })
      if (!fund) throw new Error(`nothing found for "${query}"`)
      return (await instrumentVenues(context, { fund: fund.name })).map((v) => ({
        ticker: v.reference,
        venue: v.venue ?? '',
        price: { amount: Number(v.price?.amount ?? 0).toFixed(2), currency: v.currency ?? 'EUR' },
      }))
    },
  }
}
