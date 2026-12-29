'use server'

import { setLanguage, setRankingView, setReading, setTimeZone } from '@abacus/application'
import type { Language, RankingView, Reading } from '@abacus/application/vocabulary'
import { revokeAuthorization } from '@abacus/auth/authorizations'
import type {
  ActivityKind,
  AssetNature,
  DeductibleExpenses,
  InstrumentKind,
  Judgment,
  LevyStatus,
  ModifierEffect,
  PeriodRef,
  RevenueBasis,
  ThresholdMeasure,
} from '@abacus/core/domain'
import type { Answers } from '@abacus/core/domain/regime'
import {
  confirmLevyPayment,
  confirmNilReturn,
  type DueDateInput,
  withdrawNilReturn,
} from '@abacus/core/services/activityStatement'
import {
  closeActivity,
  createActivity,
  editActivity,
  reopenActivity,
  setActivityCategoryExceptions,
} from '@abacus/core/services/catalog'
import {
  cancelCommitment,
  changeAmount,
  confirmNextOccurrence,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  editCommitment,
  moveAccount,
  reviseSchedule,
  setJudgment,
  skipNextOccurrence,
} from '@abacus/core/services/commitments'
import {
  correctOperation,
  declareAsset,
  deleteOperation,
  editAsset,
  recordOperations,
  setManualPrice,
  stopFollowing,
} from '@abacus/core/services/investments'
import {
  cancelInvoice,
  correctInvoice,
  declareInvoice,
  remindInvoice,
  settleInvoice,
} from '@abacus/core/services/invoices'
import {
  addModifier,
  closeLevy,
  createLevy,
  createThreshold,
  deleteLevy,
  editLevy,
  editThreshold,
  type NewLevy,
  removeInput,
  removeModifier,
  removeThreshold,
  setInput,
  supersedeLevy,
} from '@abacus/core/services/levies'
import {
  applyRegime,
  previewRegime,
  type QuestionnaireStep,
  questionnaire,
  type RegimePreview,
} from '@abacus/core/services/regimes'
import { revalidatePath } from 'next/cache'
import { cookies, headers } from 'next/headers'
import { getTranslations } from 'next-intl/server'
import { BROWSER_LANGUAGE } from '@/i18n/config'
import {
  actorIdFromName,
  checkFields,
  checkRates,
  errorRedirect,
  type FieldRule,
  type FormState,
  fieldError,
  type Numbers,
  numbersOf,
  opt,
  period,
  type Refused,
  refreshAll,
  refusal,
  refused,
  requireUserId,
  scheduleFrom,
  sharesOf,
  str,
} from '@/lib/actions/shared'
import { READING_COOKIE } from '@/lib/reading'
import { requestContext } from '@/lib/request-context'

export async function createSubscriptionAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [
    { name: 'label' },
    { name: 'actor' },
    { name: 'accountId' },
    { name: 'amount', kind: 'amount' },
    { name: 'firstDueOn', kind: 'date' },
  ])
  if (invalid) return { fields: invalid }
  const every = period(formData)
  if (!every) return { fields: { period: await fieldError('required') } }
  try {
    await createSubscription(userId, {
      label: str(formData, 'label'),
      actorId: await actorIdFromName(userId, str(formData, 'actor')),
      accountId: str(formData, 'accountId'),
      direction: str(formData, 'direction') === 'incoming' ? 'incoming' : 'outgoing',
      amount: n.num('amount'),
      currency: opt(formData, 'currency'),
      ...every,
      firstDueOn: str(formData, 'firstDueOn'),
      categoryId: opt(formData, 'categoryId'),
      activityId: opt(formData, 'activityId'),
      judgment: opt(formData, 'judgment') as Judgment | undefined,
      engagedUntil: opt(formData, 'engagedUntil'),
      cardId: str(formData, 'direction') === 'incoming' ? undefined : opt(formData, 'cardId'),
      refundShares: (await sharesOf(userId, formData, n))?.map(({ perOccurrence: _, ...share }) => share),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * A scheduled placement: the two accounts, what it buys, and how often. No
 * actor and no category, because what it produces is an internal transfer.
 */
export async function createInvestmentPlanAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const rules: FieldRule[] = [
    { name: 'label' },
    { name: 'accountId' },
    { name: 'targetAccountId' },
    { name: 'amount', kind: 'amount' },
    { name: 'firstDueOn', kind: 'date' },
  ]
  // Looked up on the spot, the asset arrives as its instrument reference and is
  // declared by this submit, exactly as in the operation panel.
  if (opt(formData, 'reference') === undefined) rules.push({ name: 'assetId' })
  const invalid = await checkFields(formData, rules)
  if (invalid) return { fields: invalid }
  const every = period(formData)
  if (!every) return { fields: { period: await fieldError('required') } }
  try {
    await createInvestmentPlan(userId, {
      label: str(formData, 'label'),
      accountId: str(formData, 'accountId'),
      targetAccountId: str(formData, 'targetAccountId'),
      assetId: (await assetIdFrom(userId, formData))!,
      amount: n.num('amount'),
      ...every,
      firstDueOn: str(formData, 'firstDueOn'),
      activityId: opt(formData, 'activityId'),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function createFinancingAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [
    { name: 'label' },
    { name: 'actor' },
    { name: 'accountId' },
    { name: 'totalAmount', kind: 'amount' },
    { name: 'installmentsTotal', kind: 'count' },
    { name: 'firstDueOn', kind: 'date' },
  ])
  if (invalid) return { fields: invalid }
  const every = period(formData)
  if (!every) return { fields: { period: await fieldError('required') } }
  try {
    await createFinancing(userId, {
      label: str(formData, 'label'),
      actorId: await actorIdFromName(userId, str(formData, 'actor')),
      accountId: str(formData, 'accountId'),
      totalAmount: n.num('totalAmount'),
      installmentsTotal: n.num('installmentsTotal'),
      currency: opt(formData, 'currency'),
      firstDueOn: str(formData, 'firstDueOn'),
      ...every,
      // Present only when the schedule editor was opened; otherwise the plan
      // is generated from the total.
      installments: scheduleFrom(formData, n),
      categoryId: opt(formData, 'categoryId'),
      activityId: opt(formData, 'activityId'),
      cardId: opt(formData, 'cardId'),
      refundShares: await sharesOf(userId, formData, n),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Revises the plan of an existing financing. The panel sends the whole plan,
 * one parallel list per column, in the order the rows were rendered: that
 * order is the contractual order, and an empty id marks a line being added.
 */
export async function reviseScheduleAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const ids = formData.getAll('installmentId').map(String)
  const lines = scheduleFrom(formData, n)
  if (!lines) return { error: (await getTranslations('errors'))('schedule_empty') }
  if (lines.some((line) => !/^\d{4}-\d{2}-\d{2}$/.test(line.dueOn) || !(line.amount > 0)))
    return { error: (await getTranslations('actions.schedule'))('installmentIncomplete') }
  try {
    await reviseSchedule(
      userId,
      str(formData, 'commitmentId'),
      lines.map((line, index) => ({ id: ids[index] || undefined, ...line })),
    )
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function confirmOccurrenceAction(formData: FormData): Promise<void> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  try {
    await confirmNextOccurrence(userId, str(formData, 'commitmentId'), {
      amount: opt(formData, 'amount') ? n.num('amount') : undefined,
      happenedOn: opt(formData, 'date'),
      // "It is the new normal": historises the change instead of treating it
      // as a one-off month.
      updateReference: formData.get('newAmount') !== null,
      eurAmount: n.optNum('eurAmount'),
      // A placement also buys: the quantity is required there, and the amount
      // invested only differs when the broker left a remainder in cash.
      quantity: n.optNum('quantity'),
      investedAmount: n.optNum('investedAmount'),
    })
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

export async function skipOccurrenceAction(formData: FormData): Promise<void> {
  const userId = await requireUserId()
  try {
    await skipNextOccurrence(userId, str(formData, 'commitmentId'))
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

/**
 * Judges a subscription. Called straight from the row rather than through a
 * form: the judgment travels as an argument, so there is no empty field to
 * swallow, and a refusal comes back to the row that asked for it. The note
 * comes from the panel that annotates the judgment; the row's selector sends
 * none, which keeps the note already written.
 */
export async function setJudgmentAction(
  commitmentId: string,
  judgment: Judgment,
  note?: string,
): Promise<string | null> {
  const userId = await requireUserId()
  try {
    await setJudgment(userId, commitmentId, judgment, note?.trim())
  } catch (e) {
    return refusal(e)
  }
  refreshAll()
  return null
}

/**
 * Corrects what a commitment says about itself. Neither the amount nor the
 * account is here: both are dated histories with their own gesture, and a
 * financing's amount comes from its schedule.
 */
export async function editCommitmentAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  // A placement pays nobody, so its panel shows no actor and asks for what it
  // buys instead: the two shapes are validated for what they each carry.
  const placement = formData.get('placement') !== null
  const invalid = await checkFields(
    formData,
    placement
      ? [{ name: 'label' }, { name: 'targetAccountId' }, { name: 'assetId' }]
      : [{ name: 'label' }, { name: 'actor' }],
  )
  if (invalid) return { fields: invalid }
  const every = period(formData)
  if (!every) return { fields: { period: await fieldError('required') } }
  try {
    await editCommitment(userId, str(formData, 'commitmentId'), {
      label: str(formData, 'label'),
      ...(placement
        ? {
            targetAccountId: str(formData, 'targetAccountId'),
            assetId: str(formData, 'assetId'),
          }
        : {
            actorId: await actorIdFromName(userId, str(formData, 'actor')),
            categoryId: opt(formData, 'categoryId') ?? null,
            // Financings never carry one, and the panel does not show the field
            // for them: an empty value clears it rather than being refused.
            engagedUntil: opt(formData, 'engagedUntil') ?? null,
          }),
      activityId: opt(formData, 'activityId') ?? null,
      ...every,
      // Only where the panel offered one: an empty choice then means a direct debit.
      ...(formData.get('cardField') !== null && { cardId: opt(formData, 'cardId') ?? null }),
      // Only where the panel offered them: every row removed drops the shares.
      refundShares: await sharesOf(userId, formData, await numbersOf(formData)),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Moves the debit (or credit) to another account, from a date. Dated because a
 * move is usually known before it happens, and because an occurrence confirmed
 * afterwards must still land on the account the money really left.
 */
export async function changeCommitmentAccountAction(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const userId = await requireUserId()
  const invalid = await checkFields(formData, [{ name: 'accountId' }, { name: 'effectiveOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await moveAccount(
      userId,
      str(formData, 'commitmentId'),
      str(formData, 'accountId'),
      str(formData, 'effectiveOn'),
    )
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function changePriceAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [
    { name: 'amount', kind: 'amount' },
    { name: 'effectiveOn', kind: 'date' },
  ])
  if (invalid) return { fields: invalid }
  try {
    await changeAmount(userId, str(formData, 'commitmentId'), n.num('amount'), str(formData, 'effectiveOn'), {
      currency: opt(formData, 'currency'),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function cancelCommitmentAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const invalid = await checkFields(formData, [{ name: 'effectiveOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await cancelCommitment(userId, str(formData, 'commitmentId'), str(formData, 'effectiveOn'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** What an invoice needs to exist; the rates and their amounts are optional, the service fills them. */
const INVOICE_RULES: FieldRule[] = [
  { name: 'client' },
  { name: 'issuedOn', kind: 'date' },
  { name: 'baseAmount', kind: 'amount' },
]

/**
 * The figures as the panel sends them: a rate and its amount both, whichever
 * was typed, because an amount given is the truth and the rate only proposes.
 */
function invoiceFigures(formData: FormData, n: Numbers) {
  return {
    reference: opt(formData, 'reference'),
    issuedOn: str(formData, 'issuedOn'),
    dueOn: opt(formData, 'dueOn'),
    baseAmount: n.num('baseAmount'),
    vatRate: n.optNum('vatRate'),
    vatAmount: n.optNum('vatAmount'),
    withholdingRate: n.optNum('withholdingRate'),
    withholdingAmount: n.optNum('withholdingAmount'),
    currency: opt(formData, 'currency'),
    note: opt(formData, 'note'),
  }
}

export async function declareInvoiceAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [{ name: 'activityId' }, ...INVOICE_RULES])
  if (invalid) return { fields: invalid }
  try {
    await declareInvoice(userId, {
      activityId: str(formData, 'activityId'),
      actorId: await actorIdFromName(userId, str(formData, 'client')),
      ...invoiceFigures(formData, n),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** Same panel as the declaration, so the invoice is rebuilt whole: an emptied field clears. */
export async function correctInvoiceAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, INVOICE_RULES)
  if (invalid) return { fields: invalid }
  try {
    const figures = invoiceFigures(formData, n)
    await correctInvoice(userId, str(formData, 'invoiceId'), {
      ...figures,
      actorId: await actorIdFromName(userId, str(formData, 'client')),
      reference: figures.reference ?? null,
      dueOn: figures.dueOn ?? null,
      note: figures.note ?? null,
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * "The client paid": writes the income that pays the invoice, onto the chosen
 * account. The amount is editable on the way, because a payment arrives
 * partial as often as whole.
 */
export async function settleInvoiceAction(formData: FormData): Promise<void> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  try {
    await settleInvoice(userId, str(formData, 'invoiceId'), {
      amount: n.optNum('amount'),
      date: opt(formData, 'date'),
      accountId: str(formData, 'accountId'),
    })
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

/**
 * "Relancée": today from the row's menu, which sends no date, or on the day its
 * panel says. A panel whose date was emptied is refused, not taken for today.
 */
export async function remindInvoiceAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  if (formData.has('remindedOn')) {
    const invalid = await checkFields(formData, [{ name: 'remindedOn', kind: 'date' }])
    if (invalid) return { fields: invalid }
  }
  try {
    await remindInvoice(userId, str(formData, 'invoiceId'), opt(formData, 'remindedOn'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** The due date a row of the schedule names, as the service takes it. */
function dueDateOf(formData: FormData, n: Numbers): DueDateInput {
  return {
    levyId: str(formData, 'levyId'),
    periodStart: str(formData, 'periodStart'),
    entry: str(formData, 'entry') === 'regularization' ? 'regularization' : 'period',
    instalment: n.num('instalment') || undefined,
  }
}

/**
 * "Déclarée à 0": the return of a period with nothing in it was filed at zero,
 * which is what answers it, no payment of zero being possible.
 */
export async function confirmNilReturnAction(formData: FormData): Promise<void> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  try {
    await confirmNilReturn(userId, dueDateOf(formData, n))
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

/** Takes back a return said filed at zero by mistake: the period is owed again. */
export async function withdrawNilReturnAction(formData: FormData): Promise<void> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  try {
    await withdrawNilReturn(userId, dueDateOf(formData, n))
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

/**
 * "Payé": records what really left against one due date of a rule, which is
 * what makes its reserve fall. The amount is editable like a commitment's,
 * because an assessment differing from the estimate is the normal case and the
 * gap is worth seeing rather than smoothing over.
 */
export async function confirmLevyPaymentAction(formData: FormData): Promise<void> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const actor = str(formData, 'actor')
  if (actor === '') errorRedirect(formData, (await getTranslations('actions.levy'))('payeeMissing'))
  try {
    await confirmLevyPayment(userId, {
      ...dueDateOf(formData, n),
      amount: n.num('amount'),
      date: str(formData, 'date'),
      accountId: str(formData, 'accountId'),
      actorId: await actorIdFromName(userId, actor),
    })
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

export async function cancelInvoiceAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const invalid = await checkFields(formData, [{ name: 'cancelledOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await cancelInvoice(userId, str(formData, 'invoiceId'), str(formData, 'cancelledOn'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * The regime of an activity, as the panel states it. A personal activity sends
 * its kind alone and everything else falls back to the defaults, which are what
 * "no regime" is; a business one sends every field, so what is not filled is
 * cleared, not kept.
 */
function activitySettings(formData: FormData, n: Numbers) {
  const vatRegistered = formData.get('vatRegistered') !== null
  const kind = str(formData, 'kind') as ActivityKind
  return {
    kind,
    // The panel only asks a business one what it lives on, and a checklist
    // sent whole means an empty one detaches everything.
    accountIds: kind === 'business' ? formData.getAll('accountIds').map(String) : undefined,
    startedOn: opt(formData, 'startedOn') ?? null,
    fiscalYearStartMonth: n.optNum('fiscalYearStartMonth'),
    fiscalYearStartDay: n.optNum('fiscalYearStartDay'),
    revenueBasis: opt(formData, 'revenueBasis') as RevenueBasis | undefined,
    vatRegistered,
    defaultVatRate: vatRegistered ? (n.optNum('defaultVatRate') ?? null) : null,
    deductibleExpenses: opt(formData, 'deductibleExpenses') as DeductibleExpenses | undefined,
    regimeLabel: opt(formData, 'regimeLabel') ?? null,
    jurisdiction: opt(formData, 'jurisdiction') ?? null,
    currency: opt(formData, 'currency'),
  }
}

async function activityInvalid(formData: FormData): Promise<Record<string, string> | null> {
  const n = await numbersOf(formData)
  const errors = {
    ...(await checkFields(formData, [{ name: 'name' }])),
    ...(await checkRates(formData, ['defaultVatRate'])),
  }
  const day = n.optNum('fiscalYearStartDay')
  if (day !== undefined && !(Number.isInteger(day) && day >= 1 && day <= 31))
    errors.fiscalYearStartDay = await fieldError('dayOfMonth')
  return Object.keys(errors).length > 0 ? errors : null
}

export async function createActivityAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await activityInvalid(formData)
  if (invalid) return { fields: invalid }
  try {
    const activity = await createActivity(userId, {
      name: str(formData, 'name'),
      ...activitySettings(formData, n),
    })
    const exceptions = formData.getAll('exceptionCategoryIds').map(String)
    if (exceptions.length > 0) await setActivityCategoryExceptions(userId, activity.id, exceptions)
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function editActivityAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await activityInvalid(formData)
  if (invalid) return { fields: invalid }
  try {
    await editActivity(userId, str(formData, 'activityId'), {
      name: str(formData, 'name'),
      ...activitySettings(formData, n),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function closeActivityAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const invalid = await checkFields(formData, [{ name: 'closedOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await closeActivity(userId, str(formData, 'activityId'), str(formData, 'closedOn'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function reopenActivityAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  try {
    await reopenActivity(userId, str(formData, 'activityId'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** The whole list at once: what is unchecked is dropped, which is what a checklist says. */
export async function setActivityExceptionsAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  try {
    await setActivityCategoryExceptions(
      userId,
      str(formData, 'activityId'),
      formData.getAll('exceptionCategoryIds').map(String),
    )
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * The guided creation of a business activity: the catalog walks the tree, the
 * screen only puts the questions. Reading the catalog costs no query, but it
 * still goes through an action: the models live in the server bundle, and the
 * walk has to stay the one the MCP takes, not a second one written for a form.
 */
export async function regimeStepAction(
  jurisdictionId: string,
  answers: Answers,
): Promise<{ step?: QuestionnaireStep; error?: string }> {
  await requireUserId()
  try {
    return { step: questionnaire(jurisdictionId, answers) }
  } catch (e) {
    return { error: await refusal(e) }
  }
}

/** What a model would write, before anything is written. */
export async function regimePreviewAction(
  modelId: string,
  answers: Answers,
): Promise<{ preview?: RegimePreview; error?: string }> {
  await requireUserId()
  try {
    return { preview: previewRegime(modelId, answers) }
  } catch (e) {
    return { error: await refusal(e) }
  }
}

/**
 * The answers travel one field each, named after their question, so nothing
 * has to be parsed back out of a blob and a stray field cannot pass for one.
 */
const ANSWER_PREFIX = 'answer.'

function answersFrom(formData: FormData): Answers {
  const answers: Answers = {}
  for (const [key, value] of formData.entries())
    if (key.startsWith(ANSWER_PREFIX)) answers[key.slice(ANSWER_PREFIX.length)] = String(value)
  return answers
}

/**
 * Creates the activity and the rules the model holds, in one transaction. From
 * here they belong to the user: the catalog will never reach them again.
 */
export async function createActivityFromRegimeAction(
  _prev: FormState,
  formData: FormData,
): Promise<FormState> {
  const userId = await requireUserId()
  const invalid = await checkFields(formData, [{ name: 'name' }])
  if (invalid) return { fields: invalid }
  try {
    await applyRegime(userId, {
      name: str(formData, 'name'),
      modelId: str(formData, 'modelId'),
      answers: answersFrom(formData),
      startedOn: opt(formData, 'startedOn') ?? null,
      accountIds: formData.getAll('accountIds').map(String),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Settles the reading every page load starts from. This is the only gesture
 * that writes it, and it drops whatever a screen was switched to along the
 * way: naming the way you count is not asking to keep reading the other way
 * for the rest of the visit.
 *
 * Whatever type its caller sees, what an action receives was sent by a
 * browser: the entry it calls refuses a value outside the list.
 */
export async function setReadingPreferenceAction(reading: Reading): Promise<Refused | null> {
  const context = await requestContext()
  try {
    await setReading(context, { reading })
  } catch (e) {
    return refused(e)
  }
  ;(await cookies()).delete(READING_COOKIE)
  refreshAll()
  return null
}

/** Settles how the Analyse screen draws its ranking. A display only: no figure moves. */
export async function setRankingViewPreferenceAction(rankingView: RankingView): Promise<Refused | null> {
  const context = await requestContext()
  try {
    await setRankingView(context, { rankingView })
  } catch (e) {
    return refused(e)
  }
  revalidatePath('/analysis')
  revalidatePath('/settings')
  return null
}

/**
 * Settles the language the interface speaks, or hands it back to the browser.
 * Every screen is rewritten in it, so the whole tree is revalidated.
 */
export async function setLanguagePreferenceAction(
  language: Language | typeof BROWSER_LANGUAGE,
): Promise<Refused | null> {
  const context = await requestContext()
  try {
    await setLanguage(context, { language: language === BROWSER_LANGUAGE ? null : language })
  } catch (e) {
    return refused(e)
  }
  revalidatePath('/', 'layout')
  return null
}

/**
 * Settles the time zone the person's current day is read in, as typed: only
 * the entry says what is a time zone. Every screen shows that day or counts
 * from it, so the whole tree is revalidated.
 */
export async function setTimeZonePreferenceAction(timeZone: string): Promise<Refused | null> {
  const context = await requestContext()
  try {
    await setTimeZone(context, { timeZone })
  } catch (e) {
    return refused(e)
  }
  revalidatePath('/', 'layout')
  return null
}

export async function revokeAuthorizationAction(formData: FormData): Promise<void> {
  await revokeAuthorization(await requireUserId(), str(formData, 'consentId'), await headers())
  revalidatePath('/connect-ai')
}

/**
 * What the user holds. A listed asset names where its price comes from and is
 * typed by it; without a source, its nature is the one thing only the holder
 * can say, so it is asked for instead.
 */
export async function declareAssetAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const source = opt(formData, 'source')
  const invalid = await checkFields(
    formData,
    source ? [{ name: 'name' }, { name: 'reference' }] : [{ name: 'name' }, { name: 'nature' }],
  )
  if (invalid) return { fields: invalid }
  try {
    await declareAsset(userId, {
      name: str(formData, 'name'),
      instrument: source
        ? {
            kind: str(formData, 'kind') as InstrumentKind,
            priceSource: source as 'yahoo' | 'coingecko',
            priceSourceRef: str(formData, 'reference'),
            name: opt(formData, 'description') ?? str(formData, 'name'),
          }
        : undefined,
      nature: source ? undefined : (str(formData, 'nature') as AssetNature),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function renameAssetAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const invalid = await checkFields(formData, [{ name: 'name' }])
  if (invalid) return { fields: invalid }
  try {
    await editAsset(userId, str(formData, 'assetId'), str(formData, 'name'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * The asset a panel is about: the one that was picked from what is already
 * known, or the instrument looked up on the spot, declared here. Shared by the
 * operation panel and the scheduled placement, which ask it the same way.
 *
 * Declaring is idempotent, so a rejected submit can be corrected and sent again
 * without tripping over the asset it already created.
 */
async function assetIdFrom(userId: string, formData: FormData): Promise<string | undefined> {
  const reference = opt(formData, 'reference')
  if (!reference) return opt(formData, 'assetId')
  const asset = await declareAsset(userId, {
    name: str(formData, 'assetName'),
    instrument: {
      kind: str(formData, 'kind') as InstrumentKind,
      priceSource: str(formData, 'source') as 'yahoo' | 'coingecko',
      priceSourceRef: reference,
      name: opt(formData, 'description') ?? str(formData, 'assetName'),
      isin: opt(formData, 'isin') ?? null,
    },
  })
  return asset.id
}

/**
 * One operation per submit: the panel stays open and empties itself, because
 * declaring happens in bursts. The batch API exists for the MCP, which receives
 * a whole session at once.
 *
 * The asset may not exist yet: looking for what one bought belongs to the moment
 * one declares the purchase, not to a separate errand beforehand. Declaring it
 * is idempotent, so a rejected line can be corrected and sent again without
 * tripping over the asset it already created.
 */
export async function recordOperationAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const type = str(formData, 'type') as 'buy' | 'sell' | 'dividend' | 'fee'
  const trade = type === 'buy' || type === 'sell'
  // A trade may be declared by its unit price instead of its total: that is what
  // a broker displays, and reconstructing a total from a valuation would fold
  // the difference between two venues' prices into the cost basis.
  const unitPriced = trade && opt(formData, 'unitPrice') !== undefined
  const rules: FieldRule[] = [
    { name: 'operatedOn', kind: 'date' },
    { name: unitPriced ? 'unitPrice' : 'amount', kind: 'amount' },
  ]
  if (trade) rules.push({ name: 'quantity', kind: 'amount' })
  // An asset looked up on the spot arrives as its instrument reference; a known
  // one as its id. Either satisfies "this operation is about an asset".
  if (type !== 'fee' && opt(formData, 'reference') === undefined) rules.push({ name: 'assetId' })
  const invalid = await checkFields(formData, rules)
  if (invalid) return { fields: invalid }
  const quantity = trade ? n.num('quantity') : undefined

  let assetId: string | undefined
  try {
    assetId = await assetIdFrom(userId, formData)
  } catch (e) {
    return { error: await refusal(e) }
  }
  try {
    await recordOperations(userId, [
      {
        accountId: str(formData, 'accountId'),
        assetId,
        type,
        quantity,
        // One place turns a unit price into a total: the service, so both
        // interfaces round it the same way.
        amount: unitPriced ? undefined : n.num('amount'),
        unitPrice: unitPriced ? n.num('unitPrice') : undefined,
        operatedOn: str(formData, 'operatedOn'),
        note: opt(formData, 'note'),
      },
    ])
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Corrects a declared operation. Its type and its asset are not here: changing
 * either would make it another operation, which is a deletion and a new
 * declaration, said plainly.
 */
export async function correctOperationAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const trade = str(formData, 'trade') === 'true'
  const rules: FieldRule[] = [
    { name: 'operatedOn', kind: 'date' },
    { name: 'amount', kind: 'amount' },
  ]
  if (trade) rules.push({ name: 'quantity', kind: 'amount' })
  const invalid = await checkFields(formData, rules)
  if (invalid) return { fields: invalid }
  try {
    await correctOperation(userId, str(formData, 'operationId'), {
      accountId: opt(formData, 'accountId'),
      quantity: trade ? n.num('quantity') : undefined,
      amount: n.num('amount'),
      operatedOn: str(formData, 'operatedOn'),
      note: opt(formData, 'note') ?? null,
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function deleteOperationAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  try {
    await deleteOperation(userId, str(formData, 'operationId'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** A price for what no source quotes: an SCPI revalued, a flat reappraised. */
export async function setAssetPriceAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [
    { name: 'price', kind: 'amount' },
    { name: 'pricedOn', kind: 'date' },
  ])
  if (invalid) return { fields: invalid }
  try {
    await setManualPrice(userId, str(formData, 'assetId'), n.num('price'), str(formData, 'pricedOn'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** Forgetting an asset nothing happened on: a watchlist entry, no more. */
export async function stopFollowingAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  try {
    await stopFollowing(userId, str(formData, 'assetId'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * The rules of an activity, its stated figures and its watched thresholds.
 * Everything below only reshapes a form into what the service takes: what a
 * rule guarantees and refuses is decided there, and both interfaces read it
 * at the same place.
 */

/** A repeated field, as a row-per-index list (the tables edited line by line). */
function list(formData: FormData, key: string): string[] {
  return formData.getAll(key).map((v) => String(v).trim())
}

/** A cell of a table: empty means "no bound", never zero. */
function cell(n: Numbers, raw: string): number | null {
  if (raw === '') return null
  return n.parse(raw)
}

function rows<T>(
  formData: FormData,
  n: Numbers,
  keys: string[],
  build: (values: (number | null)[], index: number) => T,
): T[] {
  const columns = keys.map((key) => list(formData, key))
  const height = Math.max(...columns.map((c) => c.length))
  return Array.from({ length: height }, (_, index) =>
    build(
      columns.map((column) => cell(n, column[index] ?? '')),
      index,
    ),
  )
}

function abatementFrom(formData: FormData, n: Numbers): unknown {
  const mode = str(formData, 'abatementMode')
  if (mode === 'rate') return { rate: n.num('abatementRate'), minAmount: n.optNum('abatementMinAmount') }
  if (mode === 'brackets')
    return {
      brackets: rows(formData, n, ['abatementUpTo', 'abatementBracketRate'], ([upTo, rate]) => ({
        upTo,
        rate: rate ?? 0,
      })),
      on: { measure: str(formData, 'abatementMeasure'), periodRef: str(formData, 'abatementPeriodRef') },
    }
  return null
}

function creditsFrom(formData: FormData, n: Numbers): unknown {
  const sources = list(formData, 'creditSource')
  const levies = list(formData, 'creditLevyId')
  const shares = list(formData, 'creditShare')
  const refs = list(formData, 'creditPeriodRef')
  const credits = sources
    .map((source, index) => ({
      source,
      levyId: levies[index] || undefined,
      share: cell(n, shares[index] ?? '') ?? undefined,
      periodRef: refs[index] || undefined,
    }))
    .filter((credit) => credit.source !== '')
  return credits.length > 0 ? credits : null
}

function dueFrom(formData: FormData, n: Numbers): unknown {
  const type = str(formData, 'dueType')
  if (type === 'fixed_dates')
    return {
      type,
      dates: rows(
        formData,
        n,
        ['dueDateMonth', 'dueDateDay', 'dueDateYearOffset'],
        ([month, day, yearOffset]) => ({ month: month ?? 0, day: day ?? 0, yearOffset: yearOffset ?? 0 }),
      ),
    }
  if (type === 'after_period')
    return {
      type,
      monthOffset: n.optNum('dueMonthOffset'),
      fromDay: n.optNum('dueFromDay'),
      toDay: n.num('dueToDay'),
    }
  return { type: 'end_of_next_month' }
}

/** Periods folded into another return, named by the index of the rule's period. */
function skipPeriodsFrom(formData: FormData): unknown {
  const indexes = list(formData, 'skipPeriod')
    .map(Number)
    .filter((n) => Number.isInteger(n))
  if (indexes.length === 0) return null
  const period = str(formData, 'period')
  if (period === 'year') return null
  return { [period]: indexes }
}

function levyFrom(formData: FormData, n: Numbers): Omit<NewLevy, 'activityId'> {
  const amountForm = str(formData, 'amountForm') as NewLevy['amountForm']
  const regularization = (opt(formData, 'regularization') ?? 'none') as NewLevy['regularization']
  return {
    name: str(formData, 'name'),
    kind: str(formData, 'kind') as NewLevy['kind'],
    validFrom: str(formData, 'validFrom'),
    validTo: opt(formData, 'validTo') ?? null,
    sourceUrl: opt(formData, 'sourceUrl') ?? null,
    verifiedOn: opt(formData, 'verifiedOn') ?? null,
    reviewOn: opt(formData, 'reviewOn') ?? null,
    // A block the form did not render sends nothing, and an empty string is
    // not a value: the service then applies the column's own default.
    status: opt(formData, 'status') as NewLevy['status'],
    baseMeasure: str(formData, 'baseMeasure') as NewLevy['baseMeasure'],
    baseLevyId: opt(formData, 'baseLevyId') ?? null,
    baseInputName: opt(formData, 'baseInputName') ?? null,
    basePeriodRef: opt(formData, 'basePeriodRef') as NewLevy['basePeriodRef'],
    baseCoefficient: n.optNum('baseCoefficient') ?? null,
    baseAbatement: abatementFrom(formData, n),
    baseAddBackLevyIds: list(formData, 'addBackLevyId').filter(Boolean),
    baseFloor: n.optNum('baseFloor') ?? null,
    baseCap: n.optNum('baseCap') ?? null,
    baseCredits: creditsFrom(formData, n),
    baseScale: opt(formData, 'baseScale') as NewLevy['baseScale'],
    amountForm,
    rate: amountForm === 'rate' ? n.num('rate') : null,
    brackets:
      amountForm === 'brackets'
        ? {
            mode: str(formData, 'bracketsMode'),
            rows: rows(
              formData,
              n,
              ['bracketUpTo', 'bracketRate', 'bracketAmount'],
              ([upTo, rate, amount]) => ({
                upTo,
                rate: rate ?? undefined,
                amount: amount ?? undefined,
              }),
            ),
          }
        : null,
    elective:
      amountForm === 'elective_base'
        ? {
            rows: rows(
              formData,
              n,
              ['electiveUpTo', 'electiveMinBase', 'electiveMaxBase'],
              ([upTo, minBase, maxBase]) => ({ upTo, minBase: minBase ?? 0, maxBase: maxBase ?? 0 }),
            ),
            inputName: str(formData, 'electiveInputName'),
            rate: n.num('electiveRate'),
          }
        : null,
    fixedAmount: amountForm === 'fixed' ? (n.optNum('fixedAmount') ?? null) : null,
    fixedInputName: amountForm === 'fixed' ? (opt(formData, 'fixedInputName') ?? null) : null,
    fixedCredit: n.optNum('fixedCredit') ?? null,
    creditInputName: opt(formData, 'creditInputName') ?? null,
    period: str(formData, 'period') as NewLevy['period'],
    due: dueFrom(formData, n),
    declarationLagMonths: n.optNum('declarationLagMonths') ?? null,
    firstDueAfterDays: n.optNum('firstDueAfterDays') ?? null,
    skipPeriods: skipPeriodsFrom(formData),
    regularization,
    regularizationParams:
      regularization === 'none'
        ? null
        : {
            settleMonthOffset: n.optNum('settleMonthOffset'),
            refundMonthOffset: n.optNum('refundMonthOffset'),
          },
    settlementCategoryId: opt(formData, 'settlementCategoryId') ?? null,
    deductible: formData.get('deductible') !== null,
    passThrough: formData.get('passThrough') !== null,
    rounding: formData.get('roundToUnit') !== null ? 'unit' : 'cent',
    note: opt(formData, 'note') ?? null,
  }
}

/** What a rule cannot do without, whichever form it takes. */
function levyRules(formData: FormData): FieldRule[] {
  const rules: FieldRule[] = [
    { name: 'name' },
    { name: 'kind' },
    { name: 'validFrom', kind: 'date' },
    { name: 'baseMeasure' },
    { name: 'amountForm' },
    { name: 'period' },
    { name: 'dueType' },
  ]
  const form = str(formData, 'amountForm')
  if (form === 'rate') rules.push({ name: 'rate' })
  if (form === 'elective_base') rules.push({ name: 'electiveInputName' }, { name: 'electiveRate' })
  if (str(formData, 'baseMeasure') === 'input') rules.push({ name: 'baseInputName' })
  if (str(formData, 'dueType') === 'after_period') rules.push({ name: 'dueToDay' })
  return rules
}

/** The page of the activity whose rules just changed. */
function refreshActivity(activityId: string) {
  revalidatePath(`/settings/activities/${activityId}`)
  refreshAll()
}

export async function createLevyAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, levyRules(formData))
  if (invalid) return { fields: invalid }
  const activityId = str(formData, 'activityId')
  try {
    await createLevy(userId, { ...levyFrom(formData, n), activityId })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

/** Corrects a rule that was mistyped. A value that changed is a supersede. */
export async function editLevyAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, levyRules(formData))
  if (invalid) return { fields: invalid }
  const activityId = str(formData, 'activityId')
  try {
    await editLevy(userId, str(formData, 'levyId'), levyFrom(formData, n))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

/**
 * The rule changes from a date: the current row closes the day before and the
 * new one starts. The form carries every field, prefilled with what the rule
 * says today, so what did not change is simply carried over.
 */
export async function supersedeLevyAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, levyRules(formData))
  if (invalid) return { fields: invalid }
  const activityId = str(formData, 'activityId')
  try {
    const { validFrom, ...changes } = levyFrom(formData, n)
    await supersedeLevy(userId, str(formData, 'levyId'), { ...changes, validFrom })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

export async function closeLevyAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const invalid = await checkFields(formData, [{ name: 'validTo', kind: 'date' }])
  if (invalid) return { fields: invalid }
  const activityId = str(formData, 'activityId')
  try {
    await closeLevy(userId, str(formData, 'levyId'), str(formData, 'validTo'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

export async function deleteLevyAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const activityId = str(formData, 'activityId')
  try {
    await deleteLevy(userId, str(formData, 'levyId'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

export async function addModifierAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [{ name: 'label' }, { name: 'effect' }])
  if (invalid) return { fields: invalid }
  const activityId = str(formData, 'activityId')
  const duration = str(formData, 'durationKind')
  try {
    await addModifier(userId, str(formData, 'levyId'), {
      label: str(formData, 'label'),
      effect: str(formData, 'effect') as ModifierEffect,
      value: n.optNum('value'),
      startsOn: opt(formData, 'startsOn'),
      durationMonths: duration === 'months' ? n.optNum('durationValue') : undefined,
      durationPeriods: duration === 'periods' ? n.optNum('durationValue') : undefined,
      endsOn: duration === 'endsOn' ? opt(formData, 'endsOn') : undefined,
      condition: opt(formData, 'condition'),
      sourceUrl: opt(formData, 'modifierSourceUrl'),
      verifiedOn: opt(formData, 'modifierVerifiedOn'),
      status: str(formData, 'modifierStatus') as LevyStatus,
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

export async function removeModifierAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const activityId = str(formData, 'activityId')
  try {
    await removeModifier(userId, str(formData, 'modifierId'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

export async function setInputAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [
    { name: 'name' },
    { name: 'validFrom', kind: 'date' },
    { name: 'value' },
  ])
  if (invalid) return { fields: invalid }
  const activityId = str(formData, 'activityId')
  try {
    await setInput(userId, activityId, {
      name: str(formData, 'name'),
      validFrom: str(formData, 'validFrom'),
      value: n.num('value'),
      note: opt(formData, 'note'),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

export async function removeInputAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const activityId = str(formData, 'activityId')
  try {
    await removeInput(userId, str(formData, 'inputId'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

function thresholdFrom(formData: FormData, n: Numbers) {
  return {
    label: str(formData, 'label'),
    measure: str(formData, 'measure') as ThresholdMeasure,
    periodRef: str(formData, 'periodRef') as PeriodRef,
    comparison: str(formData, 'comparison') === 'gte' ? ('gte' as const) : ('lte' as const),
    value: n.num('value'),
    consequence: str(formData, 'consequence'),
    sourceUrl: opt(formData, 'sourceUrl') ?? null,
    verifiedOn: opt(formData, 'verifiedOn') ?? null,
    reviewOn: opt(formData, 'reviewOn') ?? null,
  }
}

const THRESHOLD_RULES: FieldRule[] = [
  { name: 'label' },
  { name: 'measure' },
  { name: 'value' },
  { name: 'consequence' },
]

export async function createThresholdAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, THRESHOLD_RULES)
  if (invalid) return { fields: invalid }
  const activityId = str(formData, 'activityId')
  try {
    await createThreshold(userId, activityId, thresholdFrom(formData, n))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

export async function editThresholdAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, THRESHOLD_RULES)
  if (invalid) return { fields: invalid }
  const activityId = str(formData, 'activityId')
  try {
    await editThreshold(userId, str(formData, 'thresholdId'), thresholdFrom(formData, n))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}

export async function removeThresholdAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const activityId = str(formData, 'activityId')
  try {
    await removeThreshold(userId, str(formData, 'thresholdId'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshActivity(activityId)
  return { ok: true }
}
