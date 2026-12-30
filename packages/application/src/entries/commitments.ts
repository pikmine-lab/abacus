import type { Entry } from '../entry.ts'
import { createFinancing } from '../gestures/financing.create.ts'
import { createInvestmentPlan } from '../gestures/investment-plan.create.ts'
import { createSubscription } from '../gestures/subscription.create.ts'

export { createFinancing, createInvestmentPlan, createSubscription }

/**
 * The gestures that declare and correct a commitment. Each is exported from here,
 * which puts it within reach of the interfaces, and listed below, which puts it
 * under the checks that go through every entry.
 */
export const commitmentEntries: readonly Entry[] = [createSubscription, createFinancing, createInvestmentPlan]
