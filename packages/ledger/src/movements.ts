import {
  amountOf,
  type CalendarDate,
  type Currency,
  compare,
  convert,
  currency,
  currencyOf,
  type Money,
  money,
  type Rate,
  round,
} from '@abacus/kernel'
import { type Executor, Refusal } from '@abacus/platform'
import { isValidOn, monthStart } from './calendar.ts'
import { accountOf, actorOf, cardOf, categoryOf, type LedgerMovement } from './rows.ts'
import { dropEmptyStatements, type Placement, placeOnCard } from './statements.ts'
import type { MovementKind } from './vocabulary.ts'

/**
 * Every movement of money: from one source to one target, one of them at least
 * an account of the person. Which ends it has says what it is: an expense
 * leaves an account for an actor, an income comes from one, and a transfer runs
 * between two accounts of the same person.
 *
 * Accounts hold euros. What was paid in another currency is converted at the
 * rate of its day and frozen, since a past expense does not move with today's
 * rate, or replaced by the euros the bank says it took; what was paid stays
 * alongside as the original.
 *
 * What other modules attach to a movement (an activity, an invoice, a
 * commitment, the share it refunds) is neither read nor checked here: they do
 * it on the movement once it is written.
 */
export interface MovementInput {
  /** The day of the purchase with a card: a deferred one then dates the movement on its debit. */
  happenedOn: CalendarDate
  /** Above zero, in `currency`. Rounded here, once: to the cent. */
  amount: string
  /** ISO 4217 code of what was paid: euros unless it says otherwise. */
  currency?: string
  /** With a foreign currency only: the euros the bank moved, instead of the rate of the day. */
  eurAmount?: string
  sourceAccountId?: string
  sourceActorId?: string
  targetAccountId?: string
  targetActorId?: string
  categoryId?: string
  note?: string
  /** The month it is about when that is not the month it settles in: "YYYY-MM", or a day of it. */
  accrualMonth?: string
  /** Out of every analysis, while every balance still counts it. */
  ghost?: boolean
  /** The card that paid an expense, or that a merchant's refund is credited back to. */
  cardId?: string
}

/**
 * What a correction touches: anything absent keeps its value, null clears it.
 * An amount alone is the euros that moved; `currency` or `eurAmount` declares
 * the paid side anew, the stored original being its default amount.
 */
export interface MovementEdit {
  happenedOn?: CalendarDate
  amount?: string
  currency?: string
  eurAmount?: string
  sourceAccountId?: string | null
  sourceActorId?: string | null
  targetAccountId?: string | null
  targetActorId?: string | null
  categoryId?: string | null
  note?: string | null
  accrualMonth?: string | null
  ghost?: boolean
  cardId?: string | null
}

/** Gives a rate read before the transaction opened, or refuses it: a source is never asked from here. */
export type RateLookup = (currency: string, on: string) => Rate

/** A rate a movement converts at: a foreign currency, on a day. */
export interface RateNeed {
  currency: string
  on: string
}

const NO_RATES: RateLookup = (code, on) => {
  throw new Refusal('rate_not_read', `The ${code} rate of ${on} was not read before writing`)
}

const EUR = currency('EUR')

interface Ends {
  sourceAccountId: string | null
  sourceActorId: string | null
  targetAccountId: string | null
  targetActorId: string | null
}

/** What the person says of a movement, whole: declared, or as a correction leaves it. */
interface Statement extends Ends {
  /** The day they know, which a deferred card turns into its debit. */
  on: CalendarDate
  categoryId: string | null
  note: string | null
  accrualMonth: CalendarDate | null
  ghost: boolean
  cardId: string | null
}

interface Paid {
  amount: string
  originalAmount: string | null
  originalCurrency: string | null
}

const isTransfer = (ends: Pick<Ends, 'sourceAccountId' | 'targetAccountId'>) =>
  Boolean(ends.sourceAccountId && ends.targetAccountId)

function kindOf(ends: Ends): MovementKind {
  if (isTransfer(ends)) return 'transfer'
  return ends.sourceAccountId ? 'expense' : 'income'
}

const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/
const CODE = /^[A-Z]{3}$/
/** The first amount too long for its column, which keeps ten digits before the point. */
const TOO_LARGE = money('10000000000', EUR)

/** A code as it is compared: what was typed may be no code at all, which `inAccountCurrency` refuses. */
const codeOf = (typed: string = EUR) => typed.toUpperCase()

const isAboveZero = (m: Money) => compare(m, money('0', currencyOf(m))) > 0

/** What was paid, exact. Above zero, or refused: `NaN` and an exponent are no amount either. */
function paid(amount: string, code: Currency): Money {
  const read = PLAIN_DECIMAL.test(amount) ? money(amount, code) : null
  if (!read || !isAboveZero(read)) throw new Refusal('bad_amount', 'An amount is always positive')
  return read
}

/**
 * An amount as its column keeps it: two decimals, whatever its currency has.
 * It is judged once rounded, when it may be zero or too large.
 */
function kept(exact: Money): string {
  const cents = round(money(amountOf(exact), EUR))
  if (!isAboveZero(cents)) throw new Refusal('bad_amount', 'An amount is at least a cent, once rounded')
  if (compare(cents, TOO_LARGE) >= 0)
    throw new Refusal('bad_amount', 'An amount has ten digits at most before its decimals')
  return amountOf(cents)
}

/** What hit the account, resolved once: the euros that moved, and what was paid when it was not euros. */
function inAccountCurrency(
  input: { amount: string; currency?: string; eurAmount?: string },
  ends: Ends,
  on: CalendarDate,
  rates: RateLookup,
): Paid {
  const said = codeOf(input.currency)
  if (said === EUR) {
    if (input.eurAmount !== undefined)
      throw new Refusal(
        'needless_eur_amount',
        'eurAmount only goes with a foreign currency: the amount is already in euros',
      )
    return { amount: kept(paid(input.amount, EUR)), originalAmount: null, originalCurrency: null }
  }
  if (isTransfer(ends))
    throw new Refusal(
      'transfer_stays_eur',
      'A transfer between two of your accounts moves euros: declare it in euros',
    )
  if (!CODE.test(said)) throw new Refusal('bad_currency', `"${said}" is not a currency code: three letters`)
  const code = currency(said)
  const original = paid(input.amount, code)
  const originalAmount = kept(original)
  if (input.eurAmount !== undefined)
    return { amount: kept(paid(input.eurAmount, EUR)), originalAmount, originalCurrency: code }
  // From what was paid, not from what is kept of it: rounding twice could move a cent.
  const euros = convert(original, rates(code, on))
  if (!isAboveZero(round(euros)))
    throw new Refusal('bad_amount', `${input.amount} ${code} converts to less than a cent`)
  return { amount: kept(euros), originalAmount, originalCurrency: code }
}

/**
 * The rate a movement converts at, to read before the transaction that writes
 * it; none when it is in euros, when the bank's own euros are given, or when it
 * is a transfer, which is refused in a foreign currency. The day is the one the
 * person gives: a bank converts a card purchase on its day, not on its debit.
 */
export function rateNeedsOf(
  input: Pick<MovementInput, 'happenedOn' | 'currency' | 'eurAmount' | 'sourceAccountId' | 'targetAccountId'>,
): RateNeed[] {
  const code = codeOf(input.currency)
  if (code === EUR || input.eurAmount !== undefined) return []
  if (input.sourceAccountId && input.targetAccountId) return []
  return [{ currency: code, on: input.happenedOn }]
}

/** The rate a correction converts at: only one that restates a foreign amount without its euros. */
export async function correctionRateNeeds(
  sql: Executor,
  userId: string,
  id: string,
  input: MovementEdit,
): Promise<RateNeed[]> {
  if (input.currency === undefined || input.eurAmount !== undefined) return []
  const [current] = await getMovements(sql, userId, [id])
  if (!current) return []
  const { sourceAccountId, targetAccountId } = endsAfter(current, input)
  if (sourceAccountId && targetAccountId) return []
  return rateNeedsOf({ happenedOn: dayAfter(current, input), currency: input.currency })
}

/**
 * Places what a card paid. The card must debit the account the movement
 * touches: the one an expense left, the one a merchant's refund came back to.
 * It never pays a transfer. It works through its expiry month, so a purchase
 * dated later is refused, which is what makes a renewed card get its new expiry.
 *
 * `unmoved` is where a correction found the purchase and leaves it: it was
 * debited as the card then said, whatever its schedule says now.
 */
async function placeWithCard(
  tx: Executor,
  userId: string,
  said: Statement,
  unmoved: Placement | null,
): Promise<Placement> {
  if (!said.cardId) return { statementId: null, purchasedOn: null, happenedOn: said.on }
  const card = await cardOf(tx, userId, said.cardId)
  if (isTransfer(said))
    throw new Refusal(
      'transfer_has_no_card',
      'A card pays or is refunded: it never moves money between two of your accounts',
    )
  if (card.accountId !== (said.sourceAccountId ?? said.targetAccountId))
    throw new Refusal('card_other_account', `Card "${card.name}" debits another account than this movement's`)
  if (!isValidOn(card, said.on))
    throw new Refusal(
      'card_expired',
      `Card "${card.name}" expired at the end of ${card.expiryMonth.slice(0, 7)}: update its expiry if it was renewed`,
    )
  return unmoved ?? (await placeOnCard(tx, card, said.on))
}

/**
 * The rules a movement satisfies, declared or corrected: exactly one end per
 * side, one of them an account of the person, everything it names theirs, no
 * account closed before the money moved, and nothing on a transfer that only
 * makes sense for money that came in or went out.
 */
async function check(tx: Executor, userId: string, said: Statement, happenedOn: CalendarDate): Promise<void> {
  if (Boolean(said.sourceAccountId) === Boolean(said.sourceActorId))
    throw new Refusal('bad_source', 'A movement needs exactly one source: an account or an actor')
  if (Boolean(said.targetAccountId) === Boolean(said.targetActorId))
    throw new Refusal('bad_target', 'A movement needs exactly one target: an account or an actor')
  if (said.sourceActorId && said.targetActorId)
    throw new Refusal('no_owned_account', 'A movement must touch at least one of your accounts')

  for (const id of [said.sourceAccountId, said.targetAccountId]) {
    if (!id) continue
    const account = await accountOf(tx, userId, id)
    if (account.closedOn && happenedOn > account.closedOn)
      throw new Refusal('account_closed', `Account "${account.name}" is closed since ${account.closedOn}`)
  }

  if (isTransfer(said)) {
    if (said.categoryId)
      throw new Refusal('transfer_has_no_category', 'An internal transfer carries no category')
    if (said.accrualMonth)
      throw new Refusal(
        'transfer_has_no_accrual',
        'An internal transfer enters no period total, so there is no month for it to be about',
      )
    if (said.ghost)
      throw new Refusal(
        'transfer_is_never_ghost',
        'An internal transfer already enters no period total: it cannot be left out of the analysis',
      )
  }
  const actorId = said.targetActorId ?? said.sourceActorId
  if (actorId) await actorOf(tx, userId, actorId)
  if (said.categoryId) await categoryOf(tx, userId, said.categoryId)
}

/** The columns that say where a purchase sits and what day dates it, always written together. */
const placed = ({ statementId, purchasedOn, happenedOn }: Placement) => ({
  cardStatementId: statementId,
  purchasedOn,
  happenedOn,
})

/** The columns a statement fills as it is given. */
const columnsOf = ({ on: _, ...columns }: Statement) => columns

/**
 * Records a movement, `balanceCheckId` being the balance check whose gap it
 * settles. For this module: whoever declares a movement calls `declareMovement`.
 */
export async function recordMovement(
  tx: Executor,
  userId: string,
  input: MovementInput,
  { rates = NO_RATES, balanceCheckId = null }: { rates?: RateLookup; balanceCheckId?: string | null } = {},
): Promise<LedgerMovement> {
  const said: Statement = {
    on: input.happenedOn,
    sourceAccountId: input.sourceAccountId ?? null,
    sourceActorId: input.sourceActorId ?? null,
    targetAccountId: input.targetAccountId ?? null,
    targetActorId: input.targetActorId ?? null,
    categoryId: input.categoryId ?? null,
    note: input.note ?? null,
    accrualMonth: input.accrualMonth === undefined ? null : monthStart(input.accrualMonth),
    ghost: input.ghost ?? false,
    cardId: input.cardId ?? null,
  }
  const placement = await placeWithCard(tx, userId, said, null)
  const money = inAccountCurrency(input, said, said.on, rates)
  await check(tx, userId, said, placement.happenedOn)
  const row = { userId, balanceCheckId, ...columnsOf(said), ...placed(placement), ...money }
  const [recorded] = await tx<[{ id: string }]>`insert into ledger.movement ${tx(row)} returning id`
  return await movementOf(tx, userId, recorded.id)
}

/**
 * Declares a movement. Refuses what breaks a rule of `check`, a card that
 * cannot have paid it, `bad_amount`, `bad_month`, a foreign transfer and
 * needless euros. `rates` gives what `rateNeedsOf` asked for.
 */
export async function declareMovement(
  tx: Executor,
  userId: string,
  input: MovementInput,
  rates?: RateLookup,
): Promise<LedgerMovement> {
  return await recordMovement(tx, userId, input, rates ? { rates } : {})
}

function dayAfter(current: LedgerMovement, input: MovementEdit): CalendarDate {
  return input.happenedOn ?? current.purchasedOn ?? current.happenedOn
}

function endsAfter(current: LedgerMovement, input: MovementEdit): Ends {
  const { sourceAccountId, sourceActorId, targetAccountId, targetActorId } = { ...current, ...input }
  return { sourceAccountId, sourceActorId, targetAccountId, targetActorId }
}

/**
 * The movement as a correction leaves it. One that becomes a transfer drops
 * what it inherits from the expense or the income it was and a transfer never
 * carries: its month, its ghost flag, its card. Given with the correction,
 * those are refused like on a declaration. Its category is not dropped: the
 * person put it there, and says so by clearing it.
 */
function correctedBy(current: LedgerMovement, input: MovementEdit): Statement {
  const ends = endsAfter(current, input)
  const inherited = isTransfer(ends) ? { accrualMonth: null, ghost: false, cardId: null } : current
  return {
    ...ends,
    on: dayAfter(current, input),
    categoryId: input.categoryId === undefined ? current.categoryId : input.categoryId,
    note: input.note === undefined ? current.note : input.note,
    accrualMonth:
      input.accrualMonth === undefined
        ? inherited.accrualMonth
        : input.accrualMonth === null
          ? null
          : monthStart(input.accrualMonth),
    ghost: input.ghost ?? inherited.ghost,
    cardId: input.cardId === undefined ? inherited.cardId : input.cardId,
  }
}

/** The money side after a correction. An original left by the expense a transfer was goes with it. */
function paidAfter(current: LedgerMovement, input: MovementEdit, said: Statement, rates: RateLookup): Paid {
  if (input.currency === undefined && input.eurAmount === undefined) {
    const { originalAmount, originalCurrency } = isTransfer(said)
      ? { originalAmount: null, originalCurrency: null }
      : current
    const amount = input.amount === undefined ? current.amount : kept(paid(input.amount, EUR))
    return { amount, originalAmount, originalCurrency }
  }
  return inAccountCurrency(
    {
      amount: input.amount ?? current.originalAmount ?? current.amount,
      currency: input.currency ?? current.originalCurrency ?? EUR,
      ...(input.eurAmount !== undefined && { eurAmount: input.eurAmount }),
    },
    said,
    said.on,
    rates,
  )
}

/**
 * Corrects a movement: what it becomes satisfies the rules of a declaration.
 * The balance check it settles is never touched. A card purchase keeps its
 * debit unless its day or its card changes, and the statement it leaves goes
 * when nothing sits on it any more. Refuses `movement_not_found`, and what
 * `declareMovement` refuses.
 */
export async function correctMovement(
  tx: Executor,
  userId: string,
  id: string,
  input: MovementEdit,
  rates: RateLookup = NO_RATES,
): Promise<LedgerMovement> {
  // Held before it is read, or what another correction says meanwhile would be
  // written over. No stronger than the update below: what is only being tied to
  // the movement need not wait.
  await tx`select from ledger.movement where user_id = ${userId} and id = ${id} for no key update`
  const current = await movementOf(tx, userId, id)
  const said = correctedBy(current, input)
  // Compared rather than tested for presence: a form sends the whole movement
  // back, its unchanged day included.
  const stays =
    said.cardId !== null &&
    said.cardId === current.cardId &&
    said.on === (current.purchasedOn ?? current.happenedOn)
  const placement = await placeWithCard(
    tx,
    userId,
    said,
    stays
      ? {
          statementId: current.cardStatementId,
          purchasedOn: current.purchasedOn,
          happenedOn: current.happenedOn,
        }
      : null,
  )
  const money = paidAfter(current, input, said, rates)
  await check(tx, userId, said, placement.happenedOn)
  // Left out when the purchase stays where it is.
  const row = { ...columnsOf(said), ...(stays ? {} : placed(placement)), ...money }
  await tx`
    update ledger.movement set ${tx(row)}, updated_at = now() where user_id = ${userId} and id = ${id}
  `
  if (current.cardId) await dropEmptyStatements(tx, current.cardId)
  return await movementOf(tx, userId, id)
}

/**
 * Removes a movement, and the statement it leaves empty. What another module
 * attached to it is released before, by whoever owns it. Refuses
 * `movement_not_found`.
 */
export async function deleteMovement(tx: Executor, userId: string, id: string): Promise<void> {
  const [deleted] = await tx<{ cardId: string | null }[]>`
    delete from ledger.movement where user_id = ${userId} and id = ${id} returning card_id
  `
  if (!deleted) throw missing(id)
  if (deleted.cardId) await dropEmptyStatements(tx, deleted.cardId)
}

/** The movements of a user among these, in the order asked for; what is missing or someone else's is left out. */
export async function getMovements(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<LedgerMovement[]> {
  if (ids.length === 0) return []
  const rows = await sql<Omit<LedgerMovement, 'kind'>[]>`
    select m.id, m.user_id, m.happened_on, m.amount, m.currency,
           m.source_account_id, m.source_actor_id, m.target_account_id, m.target_actor_id,
           m.category_id, m.note, m.balance_check_id, m.original_amount, m.original_currency,
           m.accrual_month, m.counted_in_month, m.ghost, m.card_id, m.purchased_on, m.card_statement_id,
           s.id is not null and s.debited_on is null as awaiting_debit
    from ledger.movement m
    left join ledger.card_statement s on s.id = m.card_statement_id
    where m.user_id = ${userId} and m.id in ${sql(ids)}
  `
  const byId = new Map(rows.map((row) => [row.id, { ...row, kind: kindOf(row) }]))
  return ids.flatMap((id) => byId.get(id) ?? [])
}

/** A movement as what depends on the order of payments reads it. */
export interface SettledMovement {
  id: string
  kind: MovementKind
  amount: string
  ghost: boolean
  happenedOn: CalendarDate
  /** The day it was paid: with a deferred card, that of the purchase and not of its debit. */
  paidOn: CalendarDate
  /** Its place among them by `happenedOn`, then by entry, then by id: the order the money moved in. */
  landed: number
}

/**
 * The movements of a user among these, in the order they were paid: by day of
 * payment, then by entry, then by id. What is missing or someone else's is left
 * out. Postgres orders them: two entries may be a microsecond apart, which a
 * JavaScript date does not tell.
 */
export async function settledMovements(
  sql: Executor,
  userId: string,
  ids: readonly string[],
): Promise<SettledMovement[]> {
  const rows = await sql<(Omit<SettledMovement, 'kind'> & Ends)[]>`
    select id, amount, ghost, happened_on, coalesce(purchased_on, happened_on) as paid_on,
           (row_number() over (order by happened_on, created_at, id))::int as landed,
           source_account_id, source_actor_id, target_account_id, target_actor_id
    from ledger.movement
    where user_id = ${userId} and id = any(${[...ids]})
    order by coalesce(purchased_on, happened_on), created_at, id
  `
  return rows.map(({ sourceAccountId, sourceActorId, targetAccountId, targetActorId, ...row }) => ({
    ...row,
    kind: kindOf({ sourceAccountId, sourceActorId, targetAccountId, targetActorId }),
  }))
}

/**
 * Holds these movements until the transaction ends, by ascending id: nobody
 * corrects nor deletes them meanwhile, while something can still be tied to
 * them. An id that is absent, missing or someone else's is left out: what reads
 * it next refuses it.
 *
 * `toDelete` keeps anything from being tied to them as well, and waits for what is
 * being tied: whoever is about to delete one releases all of it first, and what
 * came after that would make the deletion fail, or wait for a gesture that waits
 * for it.
 */
export async function holdMovements(
  tx: Executor,
  userId: string,
  ids: readonly (string | null | undefined)[],
  { toDelete = false }: { toDelete?: boolean } = {},
): Promise<void> {
  const named = ids.filter((id) => typeof id === 'string')
  if (named.length === 0) return
  await tx`
    select from ledger.movement where user_id = ${userId} and id = any(${named})
    order by id ${toDelete ? tx`for update` : tx`for no key update`}
  `
}

async function movementOf(sql: Executor, userId: string, id: string): Promise<LedgerMovement> {
  const [movement] = await getMovements(sql, userId, [id])
  if (!movement) throw missing(id)
  return movement
}

function missing(id: string): Refusal {
  return new Refusal('movement_not_found', `No movement ${id} for this user`)
}
