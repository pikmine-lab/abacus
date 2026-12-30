'use server'

import {
  closeAccount,
  createAccount,
  createCategory,
  decimalText,
  editAccount,
  editCategory,
  reopenAccount,
} from '@abacus/application'
import type { AccountBehavior } from '@abacus/application/vocabulary'
import type { DayShift, DebitMode } from '@abacus/core/domain'
import {
  type CardInput,
  confirmStatement,
  createCard,
  deleteCard,
  editCard,
} from '@abacus/core/services/cards'
import {
  checkFields,
  type FormState,
  numbersOf,
  opt,
  refreshAll,
  refusal,
  requireUserId,
  str,
} from '@/lib/actions/shared'
import { requestContext } from '@/lib/request-context'

export async function createAccountAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  const openingBalance = n.optNum('openingBalance')
  const invalid = await checkFields(formData, [{ name: 'name' }])
  if (invalid) return { fields: invalid }
  try {
    await createAccount(context, {
      name: str(formData, 'name'),
      behavior: str(formData, 'behavior') as AccountBehavior,
      institution: opt(formData, 'institution') ?? null,
      openingBalance: openingBalance === undefined ? undefined : decimalText(openingBalance),
      openedOn: opt(formData, 'openedOn') ?? null,
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * What an account says about itself, its opening included. What its movements
 * did to it is history, never edited here; the panel carries every field, so a
 * cleared opening means zero.
 */
export async function editAccountAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const n = await numbersOf(formData)
  const invalid = await checkFields(formData, [{ name: 'name' }])
  if (invalid) return { fields: invalid }
  try {
    await editAccount(context, {
      id: str(formData, 'accountId'),
      name: str(formData, 'name'),
      institution: opt(formData, 'institution') ?? null,
      behavior: str(formData, 'behavior') as AccountBehavior,
      openingBalance: decimalText(n.optNum('openingBalance') ?? 0),
      openedOn: opt(formData, 'openedOn'),
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function reopenAccountAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  try {
    await reopenAccount(context, { id: str(formData, 'accountId') })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function closeAccountAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'closedOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await closeAccount(context, { id: str(formData, 'accountId'), closedOn: str(formData, 'closedOn') })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * A card as the panel sends it: the schedule only travels with a deferred
 * card, since the service refuses one on an immediate card rather than
 * storing it and forgetting it.
 */
async function cardFields(
  formData: FormData,
): Promise<{ fields?: Record<string, string>; input?: CardInput }> {
  const n = await numbersOf(formData)
  const debitMode = (str(formData, 'debitMode') || 'immediate') as DebitMode
  const deferred = debitMode === 'deferred'
  const invalid = await checkFields(formData, [
    { name: 'name' },
    { name: 'accountId' },
    { name: 'expiryMonth' },
    ...(deferred ? [{ name: 'statementDay' }, { name: 'debitDay' }] : []),
  ])
  if (invalid) return { fields: invalid }
  return {
    input: {
      name: str(formData, 'name'),
      accountId: str(formData, 'accountId'),
      expiryMonth: str(formData, 'expiryMonth'),
      debitMode,
      ...(deferred && {
        statementDay: n.num('statementDay'),
        statementShift: (str(formData, 'statementShift') || 'none') as DayShift,
        debitDay: n.num('debitDay'),
        debitShift: (str(formData, 'debitShift') || 'none') as DayShift,
      }),
    },
  }
}

export async function createCardAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const { fields, input } = await cardFields(formData)
  if (fields) return { fields }
  try {
    await createCard(userId, input!)
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function editCardAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const { fields, input } = await cardFields(formData)
  if (fields) return { fields }
  try {
    await editCard(userId, str(formData, 'cardId'), input!)
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** The bank debited a statement: the day it did, which moves every purchase of the cycle onto it. */
export async function confirmStatementAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  const invalid = await checkFields(formData, [{ name: 'debitedOn', kind: 'date' }])
  if (invalid) return { fields: invalid }
  try {
    await confirmStatement(userId, str(formData, 'statementId'), str(formData, 'debitedOn'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/** A statement validated by mistake goes back to waiting, off the balances. */
export async function undoStatementAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  try {
    await confirmStatement(userId, str(formData, 'statementId'), null)
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function deleteCardAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const userId = await requireUserId()
  try {
    await deleteCard(userId, str(formData, 'cardId'))
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

export async function createCategoryAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'name' }])
  if (invalid) return { fields: invalid }
  try {
    await createCategory(context, { name: str(formData, 'name'), groupLabel: opt(formData, 'group') })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}

/**
 * Renames a category, or moves it to another group. Nothing has to follow:
 * what is filed under it points at the category, not at its name.
 */
export async function editCategoryAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const context = await requestContext()
  const invalid = await checkFields(formData, [{ name: 'name' }])
  if (invalid) return { fields: invalid }
  try {
    await editCategory(context, {
      id: str(formData, 'categoryId'),
      name: str(formData, 'name'),
      groupLabel: opt(formData, 'group') ?? null,
    })
  } catch (e) {
    return { error: await refusal(e) }
  }
  refreshAll()
  return { ok: true }
}
