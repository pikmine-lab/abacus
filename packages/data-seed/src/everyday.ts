import { contextFor, decimalText, declareMovement } from '@abacus/application'
import { closeAccount } from '@abacus/core/services/accounts'
import { closeShare, openClaims } from '@abacus/core/services/advances'
import { refundShare } from '@abacus/core/services/movements'
import {
  addDays,
  amountBetween,
  dayOfMonthAgo,
  daysAgo,
  HISTORY_START,
  historyDays,
  random,
  weekday,
} from './calendar.ts'
import type { Cards } from './cards.ts'
import type { Ledger } from './ledger.ts'

/**
 * A year of ordinary life on the current account: groceries, bread, a
 * restaurant now and then, mostly on the deferred card. The rhythm is fixed
 * and the amounts come from a seeded generator, so the history is lively
 * without being random from one run to the next.
 */
export async function everyday(userId: string, { accounts, categories, actors }: Ledger, cards: Cards) {
  const next = random(147)
  const person = await contextFor(userId)
  const spend = async (
    happenedOn: string,
    actorId: string,
    categoryId: string,
    amount: number,
    extra: Partial<Parameters<typeof declareMovement>[1]> = {},
  ) => {
    const { movement } = await declareMovement(person, {
      happenedOn,
      amount: decimalText(amount),
      sourceAccountId: accounts.checking,
      targetActor: { id: actorId },
      categoryId,
      cardId: cards.deferred,
      ...extra,
    })
    return movement
  }

  for (const day of historyDays()) {
    const dow = weekday(day)
    const dom = Number(day.slice(8))
    if (dow === 6) await spend(day, actors.supermarket, categories.groceries, amountBetween(next, 55, 120))
    if (dow === 3) await spend(day, actors.grocer, categories.groceries, amountBetween(next, 12, 38))
    if ([1, 3, 5, 0].includes(dow) && next() < 0.7)
      await spend(day, actors.bakery, categories.groceries, amountBetween(next, 2.2, 9.5))
    if (dow === 5 && next() < 0.6) {
      const place = [actors.bistro, actors.pizzeria, actors.cafe][Math.floor(next() * 3)]!
      await spend(day, place, categories.restaurants, amountBetween(next, 16, 52))
    }
    if (dom === 17 && next() < 0.6)
      await spend(day, actors.pharmacy, categories.health, amountBetween(next, 7, 34))
    if (dom === 9 && next() < 0.35)
      await spend(day, actors.clothing, categories.clothing, amountBetween(next, 35, 140))
    if (dom === 22 && next() < 0.3)
      await spend(day, actors.train, categories.train, amountBetween(next, 28, 96), { cardId: undefined })
    // Every month on the 5th, part of the salary goes to savings.
    if (dom === 5)
      await declareMovement(person, {
        happenedOn: day,
        amount: '600',
        sourceAccountId: accounts.checking,
        targetAccountId: accounts.savings,
      })
  }

  // A long weekend in London five months ago, paid in pounds: the bank's euro
  // figure is given, as it shows on the statement.
  const trip = dayOfMonthAgo(5, 11)
  for (const [offset, actorId, pounds, euros] of [
    [0, actors.londonHotel, 312, '364.21'],
    [1, actors.londonMuseum, 24.5, '28.6'],
    [1, actors.londonPub, 41.8, '48.79'],
  ] as const)
    await spend(addDays(trip, offset), actorId, categories.travel, pounds, {
      currency: 'GBP',
      eurAmount: euros,
    })

  // The claim a person holds on an expense, to pay back or write off.
  const claimOn = async (movementId: string, debtor: string) =>
    (await openClaims(userId)).find((c) => c.movement?.id === movementId && c.share.debtorActorId === debtor)!
      .share.id

  // A dinner and a concert shared with a friend: the dinner was paid back, the
  // concert is still owed and leads the movements screen.
  const repaid = await spend(dayOfMonthAgo(2, 6), actors.bistro, categories.restaurants, 96, {
    refundShares: [{ debtor: { id: actors.friend }, amount: '48' }],
  })
  await refundShare(userId, await claimOn(repaid.id, actors.friend), { on: dayOfMonthAgo(2, 19) })
  await spend(daysAgo(12), actors.concert, categories.outings, 120, {
    refundShares: [{ debtor: { id: actors.friend }, amount: '60' }],
  })
  // A pizza night three months ago: half of the share came back, the rest was
  // let go, so the claim reads as written off.
  const forgiven = await spend(dayOfMonthAgo(3, 14), actors.pizzeria, categories.restaurants, 64, {
    refundShares: [{ debtor: { id: actors.friend }, amount: '32' }],
  })
  const forgivenClaim = await claimOn(forgiven.id, actors.friend)
  await refundShare(userId, forgivenClaim, { amount: 16, on: dayOfMonthAgo(3, 20) })
  await closeShare(userId, forgivenClaim)

  // A birthday dinner for four, paid at once: each guest owes a share and pays
  // it back in their own time. Nora paid the next day, Jules transferred
  // half, Alex has not yet.
  const birthday = await spend(dayOfMonthAgo(1, 9), actors.bistro, categories.restaurants, 184, {
    refundShares: [
      { debtor: { id: actors.friend }, amount: '46' },
      { debtor: { id: actors.nora }, amount: '46' },
      { debtor: { id: actors.jules }, amount: '46' },
    ],
  })
  await refundShare(userId, await claimOn(birthday.id, actors.nora), { on: dayOfMonthAgo(1, 10) })
  await refundShare(userId, await claimOn(birthday.id, actors.jules), {
    amount: 23,
    on: dayOfMonthAgo(1, 15),
  })

  // A birthday gift: it reached the account but says nothing about the flows.
  await declareMovement(person, {
    happenedOn: dayOfMonthAgo(4, 21),
    amount: '150',
    sourceActor: { id: actors.family },
    targetAccountId: accounts.checking,
    categoryId: categories.gifts,
    ghost: true,
    note: "Cadeau d'anniversaire",
  })

  // An old joint account, emptied into the current one and closed.
  const emptied = addDays(HISTORY_START, 20)
  await declareMovement(person, {
    happenedOn: emptied,
    amount: '320',
    sourceAccountId: accounts.joint,
    targetAccountId: accounts.checking,
  })
  await closeAccount(userId, accounts.joint, addDays(emptied, 1))
}
