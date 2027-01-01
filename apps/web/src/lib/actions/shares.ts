'use server'

import {
  closeShare,
  dropSharePlan,
  planShare,
  refundShare,
  removeShare,
  unlinkRefund,
} from '@abacus/application'
import {
  checkFields,
  errorRedirect,
  type FormState,
  fieldError,
  numbersOf,
  opt,
  period,
  refreshAll,
  refusal,
  scheduleFrom,
  str,
} from '@/lib/actions/shared'
import { requestContext } from '@/lib/request-context'

/**
 * Takes an income off the share it paid back, or off the reserve it fed: it
 * is a plain income again. Called directly by the link's own button, after its
 * confirmation.
 */
export async function unlinkRefundAction(movementId: string): Promise<FormState> {
  const context = await requestContext()
  try {
    await unlinkRefund(context, { movementId })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Drops a share by name; its refunds, if any, become plain incomes again. The
 * share's own button calls it, after a confirmation that says so.
 */
export async function removeShareAction(shareId: string): Promise<FormState> {
  const context = await requestContext()
  try {
    await removeShare(context, { id: shareId })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * "It came back": writes the income that pays a claim back. The amount is
 * editable on the way, because a refund arrives partial as often as whole;
 * left empty, it is all that is still owed.
 */
export async function refundShareAction(formData: FormData): Promise<void> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  try {
    await refundShare(context, {
      id: str(formData, 'shareId'),
      amount: n.optAmount('amount'),
      on: opt(formData, 'date'),
    })
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

export async function closeShareAction(formData: FormData): Promise<void> {
  const context = await requestContext()
  try {
    await closeShare(context, { id: str(formData, 'shareId') })
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

/**
 * When a debtor said they would pay a claim back: a count of equal payments a
 * period apart, or the lines adjusted one by one. `drop` forgets the plan.
 */
export async function planShareAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  const id = str(formData, 'shareId')
  try {
    if (formData.get('drop') !== null) await dropSharePlan(context, { id })
    else {
      const invalid = await checkFields(formData, [
        { name: 'installmentsTotal', kind: 'count' },
        { name: 'firstDueOn', kind: 'date' },
      ])
      if (invalid) return { fields: invalid }
      const every = period(formData)
      if (!every) return { fields: { period: await fieldError('required') } }
      const lines = scheduleFrom(formData, { parse: n.text })
      await planShare(
        context,
        lines
          ? { id, lines }
          : { id, count: n.num('installmentsTotal'), firstDueOn: str(formData, 'firstDueOn'), ...every },
      )
    }
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}
