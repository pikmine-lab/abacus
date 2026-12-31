import type { RefusalCode } from '@abacus/platform'
import type { Money } from '../index.ts'
import type { Installment } from './commitments.ts'
import type { MovementRef } from './ledger.ts'

/** One person's share of an expense, pointed at by the expense and the person. */
export interface ShareRef {
  expense: MovementRef
  debtor: string
}

/** One person's claim on the total of a financing, pointed at by the financing and the person. */
export interface FinancingShareRef {
  financing: string
  debtor: string
}

/** What is left of a claim still awaited, and what the debtor's plan says of it today. */
interface Awaited {
  remaining: Money
  /** The next payment the debtor's plan expects, when they gave one and are on time. */
  nextDue?: { on: string; amount: Money }
  /** What the plan expected by today and has not come back, since the first payment missed. */
  late?: { since: string; amount: Money }
}

/** A claim still awaited, as the person reads it. */
export interface OpenClaim extends Awaited {
  debtor: string
  /** The expense it was advanced on. */
  expense: MovementRef
}

/** A claim still awaited on the total of a financing, which no single expense carries. */
export interface OpenFinancingClaim extends FinancingShareRef, Awaited {}

/** The steps of shares advanced for others, their plans, closings and claims. */
export interface AdvancesSteps {
  /** The debtor paid their share back, in full or in part, on that day. */
  refundShare(input: (ShareRef | FinancingShareRef) & { amount: Money; on: string }): Promise<void>
  /**
   * The debtor paid all that was left of their share, and the gesture was sent
   * twice: the first one is recorded, the second one refused. Each interface has
   * its own way to pay a claim back, so its own code: its driver holds it to that one.
   */
  refundShareTwice(input: ShareRef & { amount: Money; on: string }): Promise<void>
  /** Nobody owes that share any more: what came back of it becomes a plain income. */
  removeShare(share: ShareRef): Promise<void>
  /** States anew how much that person owes of the expense: the code of the refusal, or null once corrected. */
  correctShare(input: ShareRef & { amount: Money }): Promise<RefusalCode | null>
  /**
   * The debtor said when they would pay: equal monthly payments from a first
   * day, unless its lines are written one by one.
   */
  planShare(input: ShareRef & { count: number; firstDueOn: string; plan?: Installment[] }): Promise<void>
  /** The same equal payments, whether or not they can be: the code of the refusal, or null once recorded. */
  proposeSharePlan(input: ShareRef & { count: number; firstDueOn: string }): Promise<RefusalCode | null>
  dropSharePlan(share: ShareRef): Promise<void>
  /** What is left of the share will never come back. */
  writeOffShare(share: ShareRef): Promise<void>
  /** The claims still awaited on an expense. */
  readOpenClaims(): Promise<OpenClaim[]>
  /** The claims still awaited on the total of a financing. */
  readOpenFinancingClaims(): Promise<OpenFinancingClaim[]>
}
