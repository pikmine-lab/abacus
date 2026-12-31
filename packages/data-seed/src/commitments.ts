import {
  cancelCommitment,
  changeCommitmentAccount,
  contextFor,
  createActor,
  createFinancing,
  createSubscription,
  declareMovement,
  judgeSubscription,
  movements,
  openClaims,
  planShare,
  Refusal,
  refundShare,
} from '@abacus/application'
import { addPeriod } from '@abacus/core/domain/period'
import { addDays, dayOfMonthAgo, daysAgo, firstMonthlyDue, TODAY } from './calendar.ts'
import type { Cards } from './cards.ts'
import type { Ledger } from './ledger.ts'
import { confirmEach, dueDates, unevenPlan } from './schedule.ts'

/**
 * What the person has signed up for, each confirmed up to yesterday so the
 * schedule reads as kept. One subscription is left with yesterday's occurrence
 * unconfirmed, so there is always something to confirm.
 */
export async function commitments(userId: string, { accounts, categories, actors }: Ledger, cards: Cards) {
  const yesterday = daysAgo(1)
  const person = await contextFor(userId)

  const actor = async (name: string) => (await createActor(person, { name })).id

  type Subscription = Parameters<typeof createSubscription>[1]
  const subscription = async (
    input: Omit<Subscription, 'actor' | 'accountId' | 'periodUnit'> & {
      actorId: string
      periodUnit?: Subscription['periodUnit']
    },
  ) => {
    const { actorId, ...terms } = input
    const { commitment } = await createSubscription(person, {
      actor: { id: actorId },
      accountId: accounts.checking,
      periodUnit: 'month',
      ...terms,
    })
    return commitment.id
  }

  type Financing = Parameters<typeof createFinancing>[1]
  const financing = async (input: Omit<Financing, 'actor' | 'accountId'> & { actorId: string }) => {
    const { actorId, ...terms } = input
    const { commitment } = await createFinancing(person, {
      actor: { id: actorId },
      accountId: accounts.checking,
      ...terms,
    })
    return commitment.id
  }

  /** What is still owed on the payments of a commitment, each occurrence apart. */
  const owedOnPayments = async (commitmentId: string) => {
    const paid = new Set((await movements(person, { commitmentId })).movements.map(({ id }) => id))
    return (await openClaims(person, {})).claims.flatMap(({ id, movement }) =>
      movement && paid.has(movement.id) ? { id, paidOn: movement.happenedOn } : [],
    )
  }
  /** What is still owed on the total of a financing. */
  const owedOnTotal = async (commitmentId: string) =>
    (await openClaims(person, {})).claims.find(({ commitment }) => commitment?.id === commitmentId)!.id

  // Paid the day before it falls due, so the movement lands in the previous
  // month and the occurrence keeps the month it is about.
  const rentFirst = firstMonthlyDue(1)
  const rent = await subscription({
    label: 'Loyer',
    actorId: actors.landlord,
    categoryId: categories.rent,
    amount: '850',
    firstDueOn: rentFirst,
    judgment: 'essential',
  })
  await confirmEach(person, rent, dueDates(rentFirst, 'month', 1, TODAY), (dueOn) => ({
    happenedOn: addDays(dueOn, -1),
  }))

  // A price rise four months ago, recorded as the new usual amount.
  const energyFirst = firstMonthlyDue(10)
  const energy = await subscription({
    label: 'Électricité',
    actorId: actors.electricity,
    categoryId: categories.energy,
    amount: '62',
    firstDueOn: energyFirst,
    judgment: 'essential',
  })
  const energyRise = dayOfMonthAgo(4, 10)
  await confirmEach(person, energy, dueDates(energyFirst, 'month', 1, yesterday), (dueOn) =>
    dueOn === energyRise ? { amount: '68', usualFromNowOn: true } : {},
  )

  // Due yesterday and not confirmed yet: the occurrence waiting on every screen.
  const telecomDay = Math.min(Number(yesterday.slice(8)), 28)
  const telecomFirst = firstMonthlyDue(telecomDay)
  const telecom = await subscription({
    label: 'Box et forfait mobile',
    actorId: actors.telecom,
    categoryId: categories.telecom,
    amount: '39.99',
    firstDueOn: telecomFirst,
    judgment: 'essential',
    engagedUntil: addPeriod(TODAY, 'month', 8),
  })
  await confirmEach(person, telecom, dueDates(telecomFirst, 'month', 1, yesterday).slice(0, -1))

  const insuranceFirst = dayOfMonthAgo(10, 15)
  const insurance = await subscription({
    label: 'Assurance habitation',
    actorId: actors.insurer,
    categoryId: categories.homeInsurance,
    amount: '186',
    periodUnit: 'year',
    firstDueOn: insuranceFirst,
    judgment: 'essential',
  })
  await confirmEach(person, insurance, dueDates(insuranceFirst, 'year', 1, yesterday))

  const transitFirst = firstMonthlyDue(2)
  const transit = await subscription({
    label: 'Abonnement transports',
    actorId: actors.transit,
    categoryId: categories.transit,
    amount: '75.2',
    firstDueOn: transitFirst,
    judgment: 'essential',
    // Half paid back by the employer with the salary, as a transport pass is.
    refundShares: [{ debtor: { id: actors.employer }, amount: '37.6' }],
  })
  await confirmEach(person, transit, dueDates(transitFirst, 'month', 1, yesterday))
  // Each month's half comes back on payday; the current month's is still owed.
  for (const { id, paidOn } of await owedOnPayments(transit)) {
    const payday = `${paidOn.slice(0, 8)}28`
    if (payday <= yesterday) await refundShare(person, { id, on: payday })
  }

  for (const [label, actorId, amount, day, judgment] of [
    ['CinéStream', actors.streaming, '13.49', 12, 'reducible'],
    ['SonoBox', actors.music, '10.99', 20, 'reducible'],
  ] as const) {
    const first = firstMonthlyDue(day)
    const id = await subscription({
      label,
      actorId,
      categoryId: categories.streaming,
      amount,
      firstDueOn: first,
      judgment,
      cardId: cards.deferred,
    })
    await confirmEach(person, id, dueDates(first, 'month', 1, yesterday))
    // Judged again during a review, with the reason written down.
    if (label === 'CinéStream')
      await judgeSubscription(person, {
        id,
        judgment: 'reducible',
        note: 'Formule avec publicité deux fois moins chère',
      })
  }

  const gymFirst = firstMonthlyDue(3)
  const gym = await subscription({
    label: 'Salle de sport',
    actorId: actors.gym,
    categoryId: categories.sport,
    amount: '34.9',
    firstDueOn: gymFirst,
    judgment: 'to_cancel',
    judgmentNote: "Presque pas utilisée depuis l'été",
  })
  await confirmEach(person, gym, dueDates(gymFirst, 'month', 1, yesterday))
  // A birthday gift given for the membership: the months after it draw on it,
  // and what is left waits for the next one.
  await declareMovement(person, {
    happenedOn: dayOfMonthAgo(3, 1),
    amount: '150',
    sourceActor: { id: actors.family },
    targetAccountId: accounts.checking,
    reservesCommitmentId: gym,
    note: 'Cadeau pour la salle',
  })

  // Guitar lessons the family pays for, in two gifts: the first ran out after
  // two months, and the second came after a third one, which stays paid in full.
  const guitarFirst = dayOfMonthAgo(5, 4)
  const guitar = await subscription({
    label: 'Cours de guitare',
    actorId: await actor('École Do Majeur'),
    categoryId: categories.outings,
    amount: '30',
    firstDueOn: guitarFirst,
  })
  for (const [monthsAgo, amount] of [
    [5, '60'],
    [2, '90'],
  ] as const)
    await declareMovement(person, {
      happenedOn: dayOfMonthAgo(monthsAgo, 1),
      amount,
      sourceActor: { id: actors.family },
      targetAccountId: accounts.checking,
      reservesCommitmentId: guitar,
      note: 'Pour les cours de guitare',
    })
  await confirmEach(person, guitar, dueDates(guitarFirst, 'month', 1, yesterday))

  // Cancelled three months ago: it closes the page, with its date.
  const magazineFirst = firstMonthlyDue(18)
  const cancelledOn = dayOfMonthAgo(3, 20)
  const magazine = await subscription({
    label: 'Journal en ligne',
    actorId: actors.magazine,
    categoryId: categories.streaming,
    amount: '9.99',
    firstDueOn: magazineFirst,
  })
  await confirmEach(person, magazine, dueDates(magazineFirst, 'month', 1, cancelledOn))
  await cancelCommitment(person, { id: magazine, effectiveOn: cancelledOn })

  // Cancelled before the money given for it was spent: what is left became an
  // income of that day.
  const potteryFirst = dayOfMonthAgo(6, 6)
  const pottery = await subscription({
    label: 'Cours de poterie',
    actorId: await actor('Atelier Terre Rouge'),
    categoryId: categories.outings,
    amount: '45',
    firstDueOn: potteryFirst,
  })
  await declareMovement(person, {
    happenedOn: dayOfMonthAgo(6, 2),
    amount: '240',
    sourceActor: { id: actors.family },
    targetAccountId: accounts.checking,
    reservesCommitmentId: pottery,
    note: 'Pour les cours de poterie',
  })
  await confirmEach(person, pottery, dueDates(potteryFirst, 'month', 1, cancelledOn))
  await cancelCommitment(person, { id: pottery, effectiveOn: cancelledOn })

  // A raise six months ago becomes the usual amount; a bonus three months ago
  // is a one-off, and stays one.
  const salaryFirst = firstMonthlyDue(28)
  const salary = await subscription({
    label: 'Salaire',
    actorId: actors.employer,
    categoryId: categories.salary,
    direction: 'incoming',
    amount: '2650',
    firstDueOn: salaryFirst,
  })
  const raise = dayOfMonthAgo(6, 28)
  const bonus = dayOfMonthAgo(3, 28)
  await confirmEach(person, salary, dueDates(salaryFirst, 'month', 1, yesterday), (dueOn) =>
    dueOn === raise ? { amount: '2720', usualFromNowOn: true } : dueOn === bonus ? { amount: '3450' } : {},
  )

  const parkingFirst = firstMonthlyDue(5)
  const parking = await subscription({
    label: 'Location du parking',
    actorId: actors.tenant,
    categoryId: categories.rentalIncome,
    direction: 'incoming',
    amount: '75',
    firstDueOn: parkingFirst,
  })
  await confirmEach(person, parking, dueDates(parkingFirst, 'month', 1, yesterday))
  // Announced today: from next month the parking rent is paid into the savings account.
  const nextMonth = addPeriod(`${TODAY.slice(0, 8)}01`, 'month', 1)
  await changeCommitmentAccount(person, {
    id: parking,
    accountId: accounts.savings,
    effectiveOn: nextMonth,
  })

  // Every two weeks, so neither monthly nor yearly.
  const basketFirst = daysAgo(109)
  const basket = await subscription({
    label: 'Panier de légumes',
    actorId: await actor('Le Panier des Lilas'),
    categoryId: categories.groceries,
    amount: '18.5',
    periodUnit: 'week',
    periodCount: 2,
    firstDueOn: basketFirst,
  })
  await confirmEach(person, basket, dueDates(basketFirst, 'week', 2, yesterday))

  // Billed in dollars, each debit stating the euros the statement shows. Declaring
  // it still needs a rate, which a machine that is offline may not have.
  const hostingFirst = dayOfMonthAgo(5, 7)
  try {
    const hosting = await subscription({
      label: 'Hébergement photo',
      actorId: await actor('Pixel Harbor'),
      categoryId: categories.software,
      amount: '12',
      currency: 'USD',
      firstDueOn: hostingFirst,
    })
    await confirmEach(person, hosting, dueDates(hostingFirst, 'month', 1, yesterday), () => ({
      eurAmount: '11.08',
    }))
  } catch (e) {
    if (!(e instanceof Refusal && e.code === 'no_exchange_rate')) throw e
    console.warn('demo data: no dollar rate (offline?), the subscription billed in dollars is left out')
  }

  // A financing under way, and one already paid off.
  const bikeFirst = dayOfMonthAgo(8, 8)
  const bike = await financing({
    label: 'Vélo électrique',
    actorId: actors.lender,
    categoryId: categories.bike,
    installmentsTotal: 12,
    totalAmount: '1800',
    firstDueOn: bikeFirst,
  })
  await confirmEach(person, bike, dueDates(bikeFirst, 'month', 1, yesterday))

  // The family gave money towards a washing machine paid in ten instalments:
  // the ones paid so far drew on it, and the rest waits for the next ones.
  const washerFirst = dayOfMonthAgo(2, 12)
  const washer = await financing({
    label: 'Lave-linge en 10 fois',
    actorId: actors.applianceStore,
    categoryId: categories.appliances,
    installmentsTotal: 10,
    totalAmount: '599',
    firstDueOn: washerFirst,
  })
  await confirmEach(person, washer, dueDates(washerFirst, 'month', 1, yesterday))
  await declareMovement(person, {
    happenedOn: dayOfMonthAgo(2, 3),
    amount: '300',
    sourceActor: { id: actors.family },
    targetAccountId: accounts.checking,
    reservesCommitmentId: washer,
    note: 'Participation au lave-linge',
  })

  // A stove whose contract states the balance due on delivery before the two
  // deposits paid ahead of it. The family covered part of it, less than the
  // three payments: which ones it covers depends on the order they are read in.
  const stovePlan = [
    { dueOn: dayOfMonthAgo(1, 11), amount: '900' },
    { dueOn: dayOfMonthAgo(3, 11), amount: '400' },
    { dueOn: dayOfMonthAgo(2, 11), amount: '400' },
    { dueOn: addDays(TODAY, 20), amount: '300' },
  ]
  const stove = await financing({
    label: 'Poêle à bois',
    actorId: await actor('Les Poêles du Vallon'),
    categoryId: categories.appliances,
    installmentsTotal: stovePlan.length,
    installments: stovePlan,
    firstDueOn: dayOfMonthAgo(3, 11),
  })
  await declareMovement(person, {
    happenedOn: dayOfMonthAgo(3, 8),
    amount: '600',
    sourceActor: { id: actors.family },
    targetAccountId: accounts.checking,
    reservesCommitmentId: stove,
    note: 'Participation au poêle',
  })
  await confirmEach(person, stove, dueDates(dayOfMonthAgo(3, 11), 'month', 1, dayOfMonthAgo(1, 11)))

  const phoneFirst = dayOfMonthAgo(11, 14)
  const phone = await financing({
    label: 'Smartphone en 4 fois',
    actorId: actors.telecom,
    categoryId: categories.telecom,
    installmentsTotal: 4,
    totalAmount: '599',
    firstDueOn: phoneFirst,
    cardId: cards.deferred,
  })
  await confirmEach(person, phone, dueDates(phoneFirst, 'month', 1, yesterday).slice(0, 4))

  // A laptop bought in three instalments for Nora, who pays it back on a
  // plan of their own, longer than the financing: six monthly payments. Two
  // came in, the third is late.
  const laptopFirst = dayOfMonthAgo(3, 10)
  const laptop = await financing({
    label: 'Ordinateur pour Nora',
    actorId: actors.lender,
    categoryId: categories.equipment,
    installmentsTotal: 3,
    totalAmount: '900',
    firstDueOn: laptopFirst,
    refundShares: [{ debtor: { id: actors.nora }, amount: '900', perOccurrence: false }],
  })
  await confirmEach(person, laptop, dueDates(laptopFirst, 'month', 1, yesterday).slice(0, 3))
  const laptopClaim = await owedOnTotal(laptop)
  await planShare(person, { id: laptopClaim, count: 6, firstDueOn: dayOfMonthAgo(3, 15) })
  for (const monthsAgo of [3, 2])
    await declareMovement(person, {
      happenedOn: dayOfMonthAgo(monthsAgo, 16),
      amount: '150',
      sourceActor: { id: actors.nora },
      targetAccountId: accounts.checking,
      refundsShareId: laptopClaim,
    })

  // A computer replaced after a claim: the insurer paid its indemnity at
  // once, before the first of the four instalments it funds. Part of it is
  // still ahead of the instalments to come.
  const computerFirst = dayOfMonthAgo(1, 5)
  const computer = await financing({
    label: 'Ordinateur portable',
    actorId: actors.lender,
    categoryId: categories.equipment,
    installmentsTotal: 4,
    totalAmount: '1650',
    firstDueOn: computerFirst,
    refundShares: [{ debtor: { id: actors.insurer }, amount: '1230', perOccurrence: false }],
  })
  await refundShare(person, { id: await owedOnTotal(computer), on: dayOfMonthAgo(1, 2) })
  await confirmEach(person, computer, dueDates(computerFirst, 'month', 1, yesterday))

  // An uneven plan written line by line, its first payment made. Jules owes a
  // fixed share of each payment, and has paid the first one back.
  const kitchenPlan = unevenPlan(TODAY)
  const kitchen = await financing({
    label: 'Cuisine équipée',
    actorId: actors.applianceStore,
    categoryId: categories.appliances,
    installmentsTotal: kitchenPlan.length,
    installments: kitchenPlan,
    firstDueOn: kitchenPlan[0]!.dueOn,
    refundShares: [{ debtor: { id: actors.jules }, amount: '90', perOccurrence: true }],
  })
  await confirmEach(person, kitchen, [kitchenPlan[0]!.dueOn])
  const [share] = await owedOnPayments(kitchen)
  await refundShare(person, { id: share!.id, on: daysAgo(20) })
}
