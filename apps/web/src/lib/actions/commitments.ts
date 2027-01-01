'use server'

import {
  cancelCommitment,
  changeCommitmentAccount,
  changeCommitmentPrice,
  confirmOccurrence,
  createFinancing,
  createInvestmentPlan,
  createSubscription,
  editCommitment,
  judgeSubscription,
  reviseSchedule,
  skipOccurrence,
} from '@abacus/application'
import type { Judgment } from '@abacus/application/vocabulary'
import { getTranslations } from 'next-intl/server'
import { assetOf, instrumentOf } from '@/lib/actions/assets'
import {
  checkFields,
  errorRedirect,
  type FieldRule,
  type FormState,
  fieldError,
  type Numbers,
  numbersOf,
  opt,
  period,
  refreshAll,
  refusal,
  refused,
  scheduleFrom,
  str,
} from '@/lib/actions/shared'
import { requestContext } from '@/lib/request-context'

/**
 * Whoever a panel names: its field autocompletes on the names already in use,
 * so one that matches nobody is a new actor on purpose, which the gesture
 * creates with what it writes.
 */
const named = (name: string) => ({ name, create: true })

/**
 * The shares a panel states, one row each: who by name, the amount its share
 * fields settled on, and on a financing whether it is owed on the total. A row
 * left blank states nothing. Undefined when the block was not offered, an empty
 * list when every row was removed: the shares there were are then dropped.
 */
function statedShares(formData: FormData, n: Numbers) {
  if (formData.get('sharesField') === null) return undefined
  return shareRows(formData, n)
}

/** The rows of the shares, or those the panel opened on when `of` says so. */
function shareRows(formData: FormData, n: Numbers, of: (field: string) => string = (field) => field) {
  const amounts = formData.getAll(of('shareAmount')).map((raw) => String(raw).trim())
  const totals = formData.getAll(of('shareOnTotal')).map(String)
  return formData.getAll(of('shareDebtor')).flatMap((raw, index) => {
    const debtor = String(raw).trim()
    const amount = amounts[index] ?? ''
    if (!debtor && !amount) return []
    return [{ debtor: named(debtor), amount: n.text(amount), perOccurrence: totals[index] !== '1' }]
  })
}

export async function createSubscriptionAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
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
    await createSubscription(context, {
      label: str(formData, 'label'),
      actor: named(str(formData, 'actor')),
      accountId: str(formData, 'accountId'),
      direction: str(formData, 'direction') === 'incoming' ? 'incoming' : 'outgoing',
      amount: n.amount('amount'),
      currency: opt(formData, 'currency'),
      ...every,
      firstDueOn: str(formData, 'firstDueOn'),
      categoryId: opt(formData, 'categoryId'),
      activityId: opt(formData, 'activityId'),
      judgment: opt(formData, 'judgment') as Judgment | undefined,
      engagedUntil: opt(formData, 'engagedUntil'),
      cardId: str(formData, 'direction') === 'incoming' ? undefined : opt(formData, 'cardId'),
      refundShares: statedShares(formData, n)?.map(({ perOccurrence: _, ...share }) => share),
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
  const context = await requestContext()
  const n = await numbersOf(formData)
  const rules: FieldRule[] = [
    { name: 'label' },
    { name: 'accountId' },
    { name: 'targetAccountId' },
    { name: 'amount', kind: 'amount' },
    { name: 'firstDueOn', kind: 'date' },
  ]
  // Looked up on the spot, the asset arrives as its instrument and is declared
  // by this submit, exactly as in the operation panel.
  if (!instrumentOf(formData)) rules.push({ name: 'assetId' })
  const invalid = await checkFields(formData, rules)
  if (invalid) return { fields: invalid }
  const every = period(formData)
  if (!every) return { fields: { period: await fieldError('required') } }
  try {
    await createInvestmentPlan(context, {
      label: str(formData, 'label'),
      accountId: str(formData, 'accountId'),
      targetAccountId: str(formData, 'targetAccountId'),
      asset: assetOf(formData)!,
      amount: n.amount('amount'),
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
  const context = await requestContext()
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
    await createFinancing(context, {
      label: str(formData, 'label'),
      actor: named(str(formData, 'actor')),
      accountId: str(formData, 'accountId'),
      totalAmount: n.amount('totalAmount'),
      installmentsTotal: n.num('installmentsTotal'),
      currency: opt(formData, 'currency'),
      firstDueOn: str(formData, 'firstDueOn'),
      ...every,
      // Present only when the schedule editor was opened; otherwise the plan
      // is generated from the total.
      installments: scheduleFrom(formData, { parse: n.text }),
      categoryId: opt(formData, 'categoryId'),
      activityId: opt(formData, 'activityId'),
      cardId: opt(formData, 'cardId'),
      refundShares: statedShares(formData, n),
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
  const context = await requestContext()
  const n = await numbersOf(formData)
  const ids = formData.getAll('installmentId').map(String)
  const lines = scheduleFrom(formData, { parse: n.text })
  if (!lines) return { error: (await getTranslations('errors'))('schedule_empty') }
  if (lines.some((line) => !/^\d{4}-\d{2}-\d{2}$/.test(line.dueOn) || !(Number(line.amount) > 0)))
    return { error: (await getTranslations('actions.schedule'))('installmentIncomplete') }
  try {
    await reviseSchedule(context, {
      id: str(formData, 'commitmentId'),
      installments: lines.map((line, index) => ({ id: ids[index] || undefined, ...line })),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * The occurrence a row shows. The page may have been open for a while: the
 * gesture is about that one, never about the one that follows it.
 */
const occurrenceShown = (formData: FormData) => ({
  id: str(formData, 'commitmentId'),
  dueOn: opt(formData, 'dueOn'),
  installmentId: opt(formData, 'installmentId'),
})

/** Why a row could not be settled, as the refreshed list says it: it has no panel to reopen. */
async function occurrenceRefusal(e: unknown): Promise<string> {
  const { code, message } = await refused(e)
  return code === 'installment_not_found'
    ? (await getTranslations('actions.occurrence'))('installmentGone')
    : message
}

export async function confirmOccurrenceAction(formData: FormData): Promise<void> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  try {
    await confirmOccurrence(context, {
      ...occurrenceShown(formData),
      amount: n.optAmount('amount'),
      happenedOn: opt(formData, 'date'),
      // "It is the new normal": historises the change instead of treating it
      // as a one-off month.
      usualFromNowOn: formData.get('newAmount') !== null,
      eurAmount: n.optAmount('eurAmount'),
      // A placement also buys: the quantity is required there, and the amount
      // invested only differs when the broker left a remainder in cash.
      quantity: n.optAmount('quantity'),
      investedAmount: n.optAmount('investedAmount'),
    })
  } catch (e) {
    errorRedirect(formData, await occurrenceRefusal(e))
  }
  refreshAll()
}

export async function skipOccurrenceAction(formData: FormData): Promise<void> {
  const context = await requestContext()
  try {
    await skipOccurrence(context, occurrenceShown(formData))
  } catch (e) {
    errorRedirect(formData, await occurrenceRefusal(e))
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
  const context = await requestContext()
  try {
    await judgeSubscription(context, { id: commitmentId, judgment, note: note?.trim() })
  } catch (e) {
    return refusal(e)
  }
  refreshAll()
  return null
}

/** The name under which a correction panel posts what the commitment carried when it opened. */
const shown = (field: string) => `shown.${field}`

/**
 * What a correction says of a field: nothing when it still holds what the
 * commitment carried, or when the panel did not offer it, null once emptied.
 */
function corrected(formData: FormData, field: string): string | null | undefined {
  if (formData.get(shown(field)) === null) return undefined
  const said = opt(formData, field) ?? null
  return said === (opt(formData, shown(field)) ?? null) ? undefined : said
}

/** The shares when a correction changes one of them, restated whole. */
function correctedShares(formData: FormData, n: Numbers) {
  const said = statedShares(formData, n)
  const compared = (rows: typeof said) =>
    JSON.stringify(rows?.map((row) => [row.debtor.name, Number(row.amount), row.perOccurrence]))
  return compared(said) === compared(shareRows(formData, n, shown)) ? undefined : said
}

/**
 * Corrects what a commitment says about itself, from what the panel changed: a
 * field left as it was keeps what the commitment holds by now. Neither the
 * amount nor the account is here: both are dated histories with their own
 * gesture, and a financing's amount comes from its schedule.
 */
export async function editCommitmentAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  // A placement pays nobody, so its panel shows no actor and asks for what it
  // buys instead: the two shapes are validated for what they each carry.
  const placement = formData.get('placement') !== null
  const invalid = await checkFields(
    formData,
    placement
      ? [
          { name: 'label' },
          { name: 'targetAccountId' },
          ...(instrumentOf(formData) ? [] : [{ name: 'assetId' }]),
        ]
      : [{ name: 'label' }, { name: 'actor' }],
  )
  if (invalid) return { fields: invalid }
  const every = period(formData)
  if (!every) return { fields: { period: await fieldError('required') } }
  const actor = corrected(formData, 'actor')
  // A fund looked up on the spot is always another one than the one in force.
  const reassigned = instrumentOf(formData) !== undefined || corrected(formData, 'assetId') !== undefined
  try {
    await editCommitment(context, {
      id: str(formData, 'commitmentId'),
      // Checked above: none of these four is ever emptied.
      label: corrected(formData, 'label') ?? undefined,
      actor: actor ? named(actor) : undefined,
      targetAccountId: corrected(formData, 'targetAccountId') ?? undefined,
      asset: reassigned ? assetOf(formData) : undefined,
      categoryId: corrected(formData, 'categoryId'),
      activityId: corrected(formData, 'activityId'),
      engagedUntil: corrected(formData, 'engagedUntil'),
      cardId: corrected(formData, 'cardId'),
      ...(corrected(formData, 'period') && every),
      refundShares: correctedShares(formData, await numbersOf(formData)),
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
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'accountId' }, { name: 'effectiveOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await changeCommitmentAccount(context, {
      id: str(formData, 'commitmentId'),
      accountId: str(formData, 'accountId'),
      effectiveOn: str(formData, 'effectiveOn'),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function changePriceAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [
    { name: 'amount', kind: 'amount' },
    { name: 'effectiveOn', kind: 'date' },
  ])
  if (invalid) return { fields: invalid }
  try {
    await changeCommitmentPrice(context, {
      id: str(formData, 'commitmentId'),
      amount: n.amount('amount'),
      currency: opt(formData, 'currency'),
      effectiveOn: str(formData, 'effectiveOn'),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function cancelCommitmentAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'effectiveOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await cancelCommitment(context, {
      id: str(formData, 'commitmentId'),
      effectiveOn: str(formData, 'effectiveOn'),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}
