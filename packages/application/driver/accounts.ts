import { declareMovement } from '@abacus/core/services/movements'
import { eur, type Steps } from '@abacus/use-case-language'
import {
  accounts,
  balanceChecks,
  cardStatements,
  cards,
  closeAccount,
  contextFor,
  correctBalanceCheck,
  createAccount,
  createCard,
  deleteBalanceCheck,
  deleteCard,
  editAccount,
  editCard,
  recordBalanceCheck,
  reopenAccount,
  settleCheckGap,
  undoStatement,
  validateStatement,
} from '../src/index.ts'
import { amountOf, type PreparationContext } from './context.ts'

const money = (value: string | number) => eur(Number(value).toFixed(2))

export function accountsSteps({ user, accountId, actorId }: PreparationContext): Partial<Steps> {
  async function card(name: string) {
    const found = (await cards(await contextFor(user.id), {})).find((c) => c.name === name)
    if (!found) throw new Error(`no card named "${name}"`)
    return found
  }
  async function statementsOf(cardName: string) {
    const { id } = await card(cardName)
    return (await cardStatements(await contextFor(user.id), { cardId: id })).statements
  }
  async function statementId(cardName: string, cutOff: string) {
    const found = (await statementsOf(cardName)).find((s) => s.cutOffOn === cutOff)
    if (!found) throw new Error(`no statement of "${cardName}" cut off on ${cutOff}`)
    return found.id
  }
  async function checksOf(account: string) {
    return (await balanceChecks(await contextFor(user.id), { accountId: await accountId(account) })).checks
  }
  async function checkId(account: string, on: string) {
    const found = (await checksOf(account)).find((c) => c.checkedOn === on)
    if (!found) throw new Error(`no check of "${account}" on ${on}`)
    return found.id
  }

  return {
    async createAccount({ name, opening, openedOn }) {
      await createAccount(await contextFor(user.id), {
        name,
        behavior: 'payment',
        openingBalance: opening?.amount,
        openedOn: opening ? (openedOn ?? '2026-01-01') : openedOn,
      })
    },
    async readAccountBalance(account) {
      const found = (await accounts(await contextFor(user.id), {})).find((a) => a.name === account)
      if (!found) throw new Error(`no account named "${account}"`)
      return eur(Number(found.balance.amount).toFixed(2))
    },
    async editAccount({ account, name, institution, opening, openedOn }) {
      await editAccount(await contextFor(user.id), {
        id: await accountId(account),
        name,
        institution,
        openingBalance: opening?.amount,
        openedOn,
      })
    },
    async closeAccount(account, on) {
      await closeAccount(await contextFor(user.id), { id: await accountId(account), closedOn: on })
    },
    async reopenAccount(account) {
      await reopenAccount(await contextFor(user.id), { id: await accountId(account) })
    },
    async readAccount(account) {
      const found = (await accounts(await contextFor(user.id), {})).find((a) => a.name === account)
      if (!found) throw new Error(`no account named "${account}"`)
      return {
        ...(found.institution ? { institution: found.institution } : {}),
        balance: money(found.balance.amount),
        closed: found.closedOn !== null,
        ...(found.closedOn ? { closedOn: found.closedOn } : {}),
      }
    },

    async createCard(input) {
      await createCard(await contextFor(user.id), {
        name: input.name,
        accountId: await accountId(input.account),
        expiryMonth: input.expiry,
        debitMode: input.debit,
        ...(input.debit === 'deferred' && {
          statementDay: input.cutOffDay,
          statementShift: 'none',
          debitDay: input.debitDay,
          debitShift: 'none',
        }),
      })
    },
    async editCard({ card: name, name: newName, expiry }) {
      await editCard(await contextFor(user.id), {
        id: (await card(name)).id,
        name: newName,
        expiryMonth: expiry,
      })
    },
    async deleteCard(name) {
      await deleteCard(await contextFor(user.id), { id: (await card(name)).id })
    },
    async readCards(account) {
      const id = await accountId(account)
      return (await cards(await contextFor(user.id), {}))
        .filter((c) => c.accountId === id)
        .map((c) =>
          c.debitMode === 'deferred'
            ? {
                name: c.name,
                expiry: c.expiryMonth.slice(0, 7),
                debit: 'deferred' as const,
                cutOffDay: c.statementDay!,
                debitDay: c.debitDay!,
              }
            : { name: c.name, expiry: c.expiryMonth.slice(0, 7), debit: 'immediate' as const },
        )
    },
    async declareCardPurchase({ card: name, amount, payee, on }) {
      const paidWith = await card(name)
      await declareMovement(user.id, {
        happenedOn: on,
        amount: amountOf(amount),
        sourceAccountId: paidWith.accountId,
        targetActorId: await actorId(payee),
        cardId: paidWith.id,
      })
    },
    async validateStatement({ card: name, cutOff, debitedOn }) {
      await validateStatement(await contextFor(user.id), { id: await statementId(name, cutOff), debitedOn })
    },
    async undoStatement({ card: name, cutOff }) {
      await undoStatement(await contextFor(user.id), { id: await statementId(name, cutOff) })
    },
    async readCardStatements(name) {
      return (await statementsOf(name)).map((s) => ({
        cutOff: s.cutOffOn,
        ...(s.debitedOn ? { debitedOn: s.debitedOn } : {}),
        amount: money(s.amount.amount),
      }))
    },

    async recordBalanceCheck({ account, balance, on, note }) {
      await recordBalanceCheck(await contextFor(user.id), {
        accountId: await accountId(account),
        declaredBalance: balance.amount,
        checkedOn: on,
        note,
      })
    },
    async correctBalanceCheck({ account, on, balance, note }) {
      await correctBalanceCheck(await contextFor(user.id), {
        id: await checkId(account, on),
        declaredBalance: balance.amount,
        note,
      })
    },
    async deleteBalanceCheck({ account, on }) {
      await deleteBalanceCheck(await contextFor(user.id), { id: await checkId(account, on) })
    },
    async settleCheckGap({ account, on, actor }) {
      await settleCheckGap(await contextFor(user.id), {
        checkId: await checkId(account, on),
        actor: { name: actor, create: true },
      })
    },
    async readBalanceChecks(account) {
      return (await checksOf(account)).map((c) => ({
        on: c.checkedOn,
        declared: money(c.declaredBalance.amount),
        computed: money(c.computedBalance.amount),
        gap: money(c.gap.amount),
        settled: c.adjustmentId !== null,
        ...(c.note ? { note: c.note } : {}),
      }))
    },
  }
}
