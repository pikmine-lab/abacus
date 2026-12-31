import type { Money } from '../index.ts'
import type { MovementRef, ShareOwed } from './ledger.ts'

export type Judgment = 'essential' | 'reducible' | 'to_cancel'

/**
 * A commitment as the person reads it in their list: the account it hits,
 * what each occurrence is worth, and when the next one is due. A financing
 * also says what is still owed, a subscription how it was judged, and one
 * someone gave money for, what is left of that reserve.
 */
export interface CommitmentView {
  account: string
  amount: Money
  nextDueOn?: string
  judgment?: Judgment
  /** What the person wrote about that judgment, when they did. */
  judgmentNote?: string
  remainingDue?: Money
  /** What was received for it and is not drawn yet. */
  reserveLeft?: Money
  /** The card it is billed to; absent on a direct debit. */
  card?: string
}

/**
 * What a commitment is about: who it pays (a recurring income: who pays it),
 * how its occurrences are filed, and what others are expected to pay back of
 * it a month, in euros, absent when nobody does.
 */
export interface CommitmentTerms {
  payee: string
  category?: string
  activity?: string
  monthlyExpectedRefund?: Money
}

/** One instalment of a financing's written plan. */
export interface Installment {
  dueOn: string
  amount: Money
}

/** One person owing part of a financing back: of each instalment, or of its total. */
export interface FinancingShareOwed extends ShareOwed {
  onTotal?: boolean
}

/** How often a commitment falls: every `count` units. */
export interface Rhythm {
  unit: 'week' | 'month' | 'year'
  count: number
}

/** What the person says when confirming an occurrence that did not go as expected. */
export interface Confirmation {
  /** What really moved, in the commitment's currency. */
  amount?: Money
  /** The day it really moved. */
  on?: string
  /** That amount is what every later occurrence is worth. */
  usualFromNowOn?: boolean
  /** A commitment in another currency: the euros the bank statement shows. */
  euros?: Money
}

/** The steps of subscriptions, recurring incomes, investment plans, financings and their occurrences. */
export interface CommitmentsSteps {
  /** A subscription debited from an account, monthly unless said otherwise, billed in the amount's currency. */
  createSubscription(input: {
    label: string
    payee: string
    account: string
    amount: Money
    firstDueOn: string
    every?: Rhythm
    /** The card it is billed to, which debits that account. */
    card?: string
  }): Promise<void>
  /** An income credited to an account, monthly unless said otherwise. */
  createRecurringIncome(input: {
    label: string
    payer: string
    account: string
    amount: Money
    firstDueOn: string
    every?: Rhythm
  }): Promise<void>
  /**
   * A placement, monthly unless said otherwise: a sum leaving an account for an
   * investment account, buying an asset there.
   */
  createInvestmentPlan(input: {
    label: string
    from: string
    to: string
    asset: string
    amount: Money
    firstDueOn: string
    every?: Rhythm
  }): Promise<void>
  /**
   * A purchase paid in monthly instalments, in the total's currency: its plan
   * computed from the total, unless its lines are written one by one.
   */
  createFinancing(input: {
    label: string
    creditor: string
    account: string
    total: Money
    instalments: number
    firstDueOn: string
    plan?: Installment[]
    /** The card its instalments are charged to, which debits that account. */
    card?: string
    shares?: FinancingShareOwed[]
  }): Promise<void>
  /**
   * Replaces the plan of a financing with the one given, whole and in order.
   * When every day given is already one of the plan, each line is the line of
   * its day, and the lines left out are dropped. Otherwise lines are matched
   * in order.
   */
  reviseSchedule(input: { financing: string; plan: Installment[] }): Promise<void>
  readSchedule(financing: string): Promise<Installment[]>
  /** Confirms the oldest occurrence still pending: as expected, unless said otherwise. */
  confirmOccurrence(commitment: string, said?: Confirmation): Promise<void>
  /**
   * Confirms the oldest pending occurrence of a placement, with the units the
   * order bought, and what was invested when it was not the whole instalment.
   */
  confirmPlacement(input: { plan: string; quantity: string; invested?: Money }): Promise<void>
  /** The oldest pending occurrence will not happen: a free month, a paused service. */
  skipOccurrence(commitment: string): Promise<void>
  /** Judges a subscription, with a note when the person writes one. */
  judgeSubscription(input: { subscription: string; judgment: Judgment; note?: string }): Promise<void>
  /** Corrects the name a commitment goes by. */
  renameCommitment(input: { commitment: string; label: string }): Promise<void>
  /** From that day on, today unless said otherwise, the commitment hits another account. */
  changeCommitmentAccount(input: { commitment: string; account: string; on?: string }): Promise<void>
  /** From today on, each occurrence is worth that much. */
  changeCommitmentAmount(input: { commitment: string; amount: Money }): Promise<void>
  /** Ends a commitment, today unless said otherwise: no more occurrences. */
  endCommitment(commitment: string, on?: string): Promise<void>
  /** Money someone gave for a commitment, held for its coming occurrences. */
  receiveForCommitment(input: {
    commitment: string
    account: string
    payer: string
    amount: Money
    on: string
  }): Promise<void>
  /** An income received for a commitment was not for it after all: it is a plain income. */
  unlinkFromCommitment(income: MovementRef): Promise<void>
  /** A commitment still running, read where the person reads it. */
  readCommitment(label: string): Promise<CommitmentView>
  /** The names of the commitments still running, of every kind, in alphabetical order. */
  readRunningCommitments(): Promise<string[]>
  /** Files a commitment under a category and an activity, and states who pays part of each occurrence back. */
  correctCommitment(input: {
    commitment: string
    category?: string
    activity?: string
    shares?: ShareOwed[]
  }): Promise<void>
  /** What a running commitment is about, read where the person reads it. */
  readCommitmentTerms(label: string): Promise<CommitmentTerms>
  /** The day an ended subscription, financing or recurring income ended, read among the ended ones. */
  readCommitmentEnd(label: string): Promise<string>
}
