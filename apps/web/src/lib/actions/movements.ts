'use server'

import {
  correctBalanceCheck,
  correctMovement,
  decimalText,
  declareMovement,
  deleteBalanceCheck,
  deleteMovement,
  recordBalanceCheck,
  settleCheckGap,
} from '@abacus/application'
import { closeShare, removeShare, setShareSchedule } from '@abacus/core/services/advances'
import { refundShare, correctMovement as unlinkRefund } from '@abacus/core/services/movements'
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
  requireUserId,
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
 * The shares a movement panel states, one row each: who by name, and the euros
 * its share fields settled on. A row left blank states nothing. Undefined when
 * the block was not offered, an empty list when every row was removed: the
 * shares there were are then dropped.
 */
function movementShares(formData: FormData, n: Numbers) {
  if (formData.get('sharesField') === null) return undefined
  const amounts = formData.getAll('shareAmount').map((raw) => String(raw).trim())
  return formData.getAll('shareDebtor').flatMap((raw, index) => {
    const debtor = String(raw).trim()
    const amount = amounts[index] ?? ''
    if (!debtor && !amount) return []
    return [{ debtor: named(debtor), amount: amount && decimalText(n.parse(amount)) }]
  })
}

/** An amount of the form as the application layer takes it; absent when the field was left empty. */
function amountText(n: Numbers, key: string): string | undefined {
  const value = n.optNum(key)
  return value === undefined ? undefined : decimalText(value)
}

/** The ends of a movement that a form states, the same for a declaration and a correction. */
function endsOf(type: string, formData: FormData) {
  const accountId = str(formData, 'accountId')
  if (type === 'transfer')
    return { sourceAccountId: accountId, targetAccountId: opt(formData, 'toAccountId') }
  const actor = named(str(formData, 'actor'))
  return type === 'expense'
    ? { sourceAccountId: accountId, targetActor: actor }
    : { sourceActor: actor, targetAccountId: accountId }
}

/** What a correction clears of the ends its type leaves out: an expense turned into a transfer loses its actor. */
const NO_ENDS = { sourceAccountId: null, sourceActor: null, targetAccountId: null, targetActor: null }

/**
 * What an income pays back, as the panel's choice encodes it: one claim, an
 * expense whose share of the sender it pays (created when they owed nothing
 * on it yet), or a commitment whose reserve it feeds. Empty: nothing.
 */
function refundTarget(value: string | undefined): {
  refundsShareId?: string
  refundsMovementId?: string
  reservesCommitmentId?: string
} {
  if (!value) return {}
  const [kind, id] = value.split(':')
  if (kind === 'claim') return { refundsShareId: id }
  if (kind === 'reserve') return { reservesCommitmentId: id }
  return { refundsMovementId: id }
}

/** The fields a movement needs, which depend on the kind being declared. */
function movementRules(type: string): FieldRule[] {
  return [
    { name: 'date', kind: 'date' },
    { name: 'amount', kind: 'amount' },
    { name: 'accountId' },
    type === 'transfer' ? { name: 'toAccountId' } : { name: 'actor' },
  ]
}

export async function declareMovementAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  const type = str(formData, 'type')
  const invalid = await checkFields(formData, movementRules(type))
  if (invalid) return { fields: invalid }
  let id: string
  try {
    const shares = type === 'expense' ? movementShares(formData, n) : undefined
    const currency = opt(formData, 'currency')
    const { movement } = await declareMovement(context, {
      happenedOn: str(formData, 'date'),
      amount: decimalText(n.num('amount')),
      currency,
      eurAmount: currency && currency !== 'EUR' ? amountText(n, 'eurAmount') : undefined,
      ...endsOf(type, formData),
      categoryId: opt(formData, 'categoryId'),
      activityId: opt(formData, 'activityId'),
      note: opt(formData, 'note'),
      accrualMonth: opt(formData, 'accrualMonth'),
      ghost: formData.get('ghost') !== null,
      ...(type === 'income' ? refundTarget(opt(formData, 'refundTarget')) : {}),
      invoiceId: opt(formData, 'invoiceId'),
      // Rendered only on an expense of an activity that reclaims VAT, so an
      // absent field is the truth everywhere else.
      vatAmount: amountText(n, 'vatAmount'),
      refundShares: shares?.length ? shares : undefined,
      refundedNow: shares?.length ? formData.get('refundedNow') !== null : undefined,
      refundedBy: type === 'expense' ? linkedIncomes(formData) : undefined,
      // No card chosen: the account was debited directly.
      cardId: type === 'transfer' ? undefined : opt(formData, 'cardId'),
    })
    id = movement.id
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true, id }
}

/**
 * Corrects a declared movement. Same shape as the declaration form, so the
 * endpoints are rebuilt from the chosen type rather than patched field by
 * field: a dépense turned into a virement has to lose its actor.
 */
export async function correctMovementAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  const type = str(formData, 'type')
  const invalid = await checkFields(formData, movementRules(type))
  if (invalid) return { fields: invalid }
  try {
    // Only an expense can be an advance, so switching a movement away from
    // expense drops its shares rather than colliding with the domain rule.
    const shares = type === 'expense' ? (movementShares(formData, n) ?? null) : null
    // The form rebuilds the money side whole, so the currency travels even as
    // 'EUR': that is what drops a wrongly declared foreign original.
    const currency = type === 'transfer' ? undefined : opt(formData, 'currency')
    await correctMovement(context, {
      id: str(formData, 'movementId'),
      happenedOn: str(formData, 'date'),
      amount: decimalText(n.num('amount')),
      currency,
      eurAmount: currency && currency !== 'EUR' ? amountText(n, 'eurAmount') : undefined,
      ...NO_ENDS,
      ...endsOf(type, formData),
      categoryId: opt(formData, 'categoryId') ?? null,
      activityId: opt(formData, 'activityId') ?? null,
      note: opt(formData, 'note') ?? null,
      // The form rebuilds the movement whole, so a closed (or unrendered)
      // attachment block detaches it, the way it drops a claim.
      accrualMonth: opt(formData, 'accrualMonth') ?? null,
      // Same: an unchecked (or unrendered) box brings the movement back into
      // the analyses, which is what the panel shows.
      ghost: formData.get('ghost') !== null,
      refundShares: shares,
      refundedBy: type === 'expense' ? linkedIncomes(formData) : undefined,
      // Only where the panel offered the choice: an empty one unlinks.
      ...(type === 'income' && formData.get('refundTargetField') !== null
        ? {
            refundsShareId: null,
            refundsMovementId: null,
            reservesCommitmentId: null,
            ...refundTarget(opt(formData, 'refundTarget')),
          }
        : {}),
      // Same as the claim: an emptied (or unrendered) field clears the VAT
      // rather than keeping a figure the panel no longer shows.
      vatAmount: amountText(n, 'vatAmount') ?? null,
      // Same: no card chosen (or none offered) means debited directly.
      cardId: type === 'transfer' ? null : (opt(formData, 'cardId') ?? null),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** The incomes a panel links to the expense it declares or corrects. */
function linkedIncomes(formData: FormData): string[] | undefined {
  const ids = formData.getAll('refundedBy').map(String).filter(Boolean)
  return ids.length > 0 ? ids : undefined
}

/**
 * Takes an income off the share it paid back, or off the reserve it fed: it
 * is a plain income again. Called directly by the link's own button, after its
 * confirmation.
 */
export async function unlinkRefundAction(movementId: string): Promise<FormState> {
  const userId = await requireUserId()
  try {
    await unlinkRefund(userId, movementId, {
      refundsMovementId: null,
      refundsShareId: null,
      reservesCommitmentId: null,
    })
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
  const userId = await requireUserId()
  try {
    await removeShare(userId, shareId)
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function deleteMovementAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  try {
    await deleteMovement(context, { id: str(formData, 'movementId') })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function recordBalanceCheckAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  // A real balance can legitimately be zero or negative, so only its shape is
  // checked here.
  const raw = str(formData, 'balance')
  if (raw === '') return { fields: { balance: await fieldError('required') } }
  if (!Number.isFinite(n.num('balance'))) return { fields: { balance: await fieldError('invalidAmount') } }
  const invalid = await checkFields(formData, [{ name: 'checkedOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await recordBalanceCheck(context, {
      accountId: str(formData, 'accountId'),
      declaredBalance: decimalText(n.num('balance')),
      checkedOn: str(formData, 'checkedOn'),
      note: opt(formData, 'note'),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Corrects a recorded check. Correcting one is re-checking: the gap is
 * recomputed for the date given, and the adjustment that settled the old one
 * follows (realigned, or removed when nothing is left to settle).
 */
export async function correctBalanceCheckAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  const raw = str(formData, 'balance')
  if (raw === '') return { fields: { balance: await fieldError('required') } }
  if (!Number.isFinite(n.num('balance'))) return { fields: { balance: await fieldError('invalidAmount') } }
  const invalid = await checkFields(formData, [{ name: 'checkedOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await correctBalanceCheck(context, {
      id: str(formData, 'checkId'),
      declaredBalance: decimalText(n.num('balance')),
      checkedOn: str(formData, 'checkedOn'),
      // The panel carries the note as it stands: emptied, it is cleared.
      note: opt(formData, 'note') ?? null,
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Settles a gap in one movement, attributed to an actor. Last resort: declaring
 * the movements that are actually missing is the right answer, and the panel
 * says so. The note is prefilled rather than defaulted server-side, so what
 * lands in the ledger is what the user read.
 */
export async function settleCheckGapAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'actor' }])
  if (invalid) return { fields: invalid }
  try {
    await settleCheckGap(context, {
      checkId: str(formData, 'checkId'),
      actor: named(str(formData, 'actor')),
      categoryId: opt(formData, 'categoryId'),
      note: opt(formData, 'note'),
      ghost: formData.get('ghost') !== null,
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function deleteBalanceCheckAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  try {
    await deleteBalanceCheck(context, { id: str(formData, 'checkId') })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * "It came back": writes the income that pays a claim back. The amount is
 * editable on the way, because a refund arrives partial as often as whole.
 */
export async function refundShareAction(formData: FormData): Promise<void> {
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  try {
    await refundShare(userId, str(formData, 'shareId'), {
      amount: opt(formData, 'amount') ? n.num('amount') : undefined,
      on: opt(formData, 'date'),
    })
  } catch (e) {
    errorRedirect(formData, await refusal(e))
  }
  refreshAll()
}

export async function closeShareAction(formData: FormData): Promise<void> {
  const userId = await requireUserId()
  try {
    await closeShare(userId, str(formData, 'shareId'))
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
  const userId = await requireUserId()
  const n = await numbersOf(formData)
  const shareId = str(formData, 'shareId')
  try {
    if (formData.get('drop') !== null) await setShareSchedule(userId, shareId, null)
    else {
      const invalid = await checkFields(formData, [
        { name: 'installmentsTotal', kind: 'count' },
        { name: 'firstDueOn', kind: 'date' },
      ])
      if (invalid) return { fields: invalid }
      const every = period(formData)
      if (!every) return { fields: { period: await fieldError('required') } }
      const lines = scheduleFrom(formData, n)
      await setShareSchedule(
        userId,
        shareId,
        lines
          ? { lines }
          : { count: n.num('installmentsTotal'), firstDueOn: str(formData, 'firstDueOn'), ...every },
      )
    }
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}
