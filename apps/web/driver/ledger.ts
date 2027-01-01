import { eur, type FinancingShareOwed, type Money, type Steps } from '@abacus/use-case-language'
import type { Locator } from 'playwright'
import { moneyOf, refusalOf, typed, type WebContext } from './context.ts'

type MovementRef = Parameters<Steps['deleteMovement']>[0]
type MovementFilter = Parameters<Steps['readMovements']>[0]

/** A day as the lists write it: "03/06/26". */
export const shortDate = (day: string) =>
  new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`))

/** "03/06/26" back to "2026-06-03". */
export const isoDay = (short: string) => {
  const [day, month, year] = short.split('/')
  return `20${year}-${month}-${day}`
}

export const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A correction's refusal, read in its form only: the panel also holds the
 * zone that deletes the movement, whose heading wears the destructive colour.
 */
export const correctionRefusal = (panel: Locator) =>
  panel.locator('form').first().locator('.text-destructive').filter({ hasText: /\S/ })

/** An amount in euros as the screens write it, inside a sentence. */
export const AMOUNT = /−?[\d\s\u202f\u00a0]+,\d{2}\s?€/

/** After a correction is saved: throws its refusal, returns once the panel is back to reading. */
export async function corrected(panel: Locator): Promise<void> {
  const refusal = correctionRefusal(panel)
  await Promise.race([refusal.first().waitFor(), panel.waitFor({ state: 'detached' })])
  if (await refusal.count()) throw new Error((await refusal.allInnerTexts()).join(' ').trim())
}

/** Types an actor's name; Tab, not Escape: Escape would close the whole panel. */
async function actor(panel: Locator, field: string, name: string, nth = 0) {
  const input = panel.getByRole('combobox', { name: field }).nth(nth)
  await input.fill(name)
  await input.press('Tab')
}

/** States who owes what, in the block every panel states shares with: one box per person. */
export async function stateShares(panel: Locator, shares: FinancingShareOwed[]): Promise<void> {
  for (const [index, { debtor, amount, onTotal }] of shares.entries()) {
    await panel.getByRole('button', { name: 'Attendre un remboursement' }).click()
    await actor(panel, 'Qui doit ?', debtor, index)
    if (onTotal) await panel.getByRole('tab', { name: 'Sur le total' }).nth(index).click()
    await panel.getByRole('textbox', { name: 'Sa part (€)' }).nth(index).fill(typed(amount))
  }
}

/** Opens a movement of the list, then its correction. */
async function correctingOf({ page, visit }: WebContext, { counterparty, on }: MovementRef) {
  await visit('/movements')
  // A transfer's line names both accounts, "Compte courant → PEA", and is
  // pointed at by the second. Two lines answering to it fail the click.
  await page
    .getByRole('button', {
      name: new RegExp(`^Ouvrir ${escaped(shortDate(on))} · (?:[^→]+ → )?${escaped(counterparty)} · `),
    })
    .click()
  await page.getByRole('dialog', { name: counterparty }).getByRole('button', { name: 'Corriger' }).click()
  return page.getByRole('dialog', { name: 'Corriger le mouvement' })
}

/** Takes an income off what it is linked to: the share it paid back, or the commitment it was received for. */
export async function detach(
  ctx: WebContext,
  income: MovementRef,
  link: 'remboursement' | 'versement',
): Promise<void> {
  const panel = await correctingOf(ctx, income)
  await panel.getByRole('button', { name: `Détacher ce ${link}` }).click()
  const confirm = ctx.page.getByRole('alertdialog', { name: `Détacher ce ${link} ?` })
  await confirm.getByRole('button', { name: 'Détacher', exact: true }).click()
  // Done at once, outside the form: the confirmation closes on the answer
  // (it hides the panel until then), and the link gives way to the offer
  // to link again, or to the refusal.
  await confirm.waitFor({ state: 'detached' })
  const refusal = correctionRefusal(panel)
  await Promise.race([
    panel.getByRole('button', { name: 'Relier à ce qu’il rembourse ou couvre' }).waitFor(),
    refusal.first().waitFor(),
  ])
  if (await refusal.count()) throw new Error((await refusal.allInnerTexts()).join(' ').trim())
}

export function ledgerSteps(ctx: WebContext): Partial<Steps> {
  const { page, visit, pickDate, settle } = ctx

  /** Opens the declaration panel on a kind of movement, its date and amount filled. */
  async function declaring(kind: 'Dépense' | 'Revenu' | 'Virement', on: string, amount: Money) {
    await visit('/movements')
    await page.getByRole('button', { name: 'Déclarer', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Déclarer un mouvement' })
    if (kind !== 'Dépense') await panel.getByRole('tab', { name: kind }).click()
    await pickDate(panel, 'Date', on)
    await panel.getByRole('textbox', { name: 'Montant' }).fill(typed(amount))
    return panel
  }

  async function choose(panel: Locator, field: string, option: string) {
    await panel.getByRole('combobox', { name: field }).click()
    await page.getByRole('option', { name: option, exact: true }).click()
  }

  async function submit(panel: Locator) {
    await panel.getByRole('button', { name: 'Déclarer', exact: true }).click()
    await settle(panel)
  }

  const correcting = (movement: MovementRef) => correctingOf(ctx, movement)

  /**
   * Picks what a movement is linked to in the field that searches it: the
   * proposal a pattern names, in one group of the proposals.
   */
  async function link(
    panel: Locator,
    { field, search, group, option }: { field: string; search: string; group: string; option: RegExp },
  ) {
    await panel.getByRole('combobox', { name: field }).fill(search)
    await page
      .getByRole('listbox', { name: field })
      .getByRole('group', { name: group })
      .getByRole('option', { name: option })
      .click()
  }

  /** What the address calls an entry, taken from the filter that names it, as a person picks it. */
  async function filterValues(chosen: { key: string; field: string; name: string }[]) {
    if (chosen.length === 0) return []
    await visit('/movements')
    await page.getByRole('button', { name: 'Filtres', exact: true }).click()
    const values: [string, string][] = []
    for (const { key, field, name } of chosen) {
      await choose(page.getByRole('dialog'), field, name)
      await page.waitForURL((url) => url.searchParams.has(key))
      values.push([key, new URL(page.url()).searchParams.get(key) as string])
    }
    return values
  }

  const lines = page.getByRole('button', { name: /^Ouvrir \d\d\/\d\d\/\d\d · / })
  /** The following lines, which come under those already there. False: they were all there. */
  async function showMore() {
    const more = page.getByRole('button', { name: /^Afficher plus/ })
    if ((await more.count()) === 0) return false
    const shown = await lines.count()
    await more.click()
    await lines.nth(shown).waitFor()
    return true
  }

  /** Opens the list on a filter, and waits for its first lines. */
  async function openMovements(filter: MovementFilter) {
    const { from, to, kind, account, actor: who, category, activity, advances, search } = filter
    const query = new URLSearchParams([
      ...(from
        ? [
            ['period', 'range'],
            ['ref', `${from}..${to}`],
          ]
        : []),
      ...(filter.reading ? [['reading', filter.reading]] : []),
      ...(kind ? [['type', kind]] : []),
      ...(advances ? [['advances', advances]] : []),
      ...(search ? [['q', search]] : []),
      ...(category === null ? [['category', 'none']] : []),
      ...(activity === null ? [['activity', 'none']] : []),
      ...(await filterValues([
        ...(account ? [{ key: 'account', field: 'Compte', name: account }] : []),
        ...(who ? [{ key: 'actor', field: 'Acteur', name: who }] : []),
        ...(category ? [{ key: 'category', field: 'Catégorie', name: category }] : []),
        ...(activity ? [{ key: 'activity', field: 'Activité', name: activity }] : []),
      ])),
      ...(filter.sort
        ? [['sort', filter.direction ? `${filter.sort}-${filter.direction}` : filter.sort]]
        : []),
    ])
    await visit(`/movements?${query}`)
    const empty = page.getByText('Rien ne correspond à cette sélection.')
    await lines.or(empty).first().waitFor()
  }

  /** The lines on screen, those before `from` left out. */
  async function readLines(from = 0) {
    const labels = await lines.evaluateAll((found) =>
      found.map((row) => row.getAttribute('aria-label') ?? ''),
    )
    return labels.slice(from).map((label) => {
      const [, day, name, amount] = label.match(/^Ouvrir (\S+) · (.+) · ([^·]+)$/) ?? []
      if (!(day && name && amount)) throw new Error(`not a movement: "${label}"`)
      // A transfer names both its accounts, "from → to".
      return { on: isoDay(day), counterparty: name.split(' → ').at(-1) as string, amount: moneyOf(amount) }
    })
  }

  return {
    async declareExpense({ account, amount, payee, on }) {
      const panel = await declaring('Dépense', on, amount)
      await choose(panel, 'Compte débité', account)
      await actor(panel, 'Payé à (acteur)', payee)
      await submit(panel)
    },
    async declareIncome({ account, amount, payer, on }) {
      const panel = await declaring('Revenu', on, amount)
      await choose(panel, 'Compte crédité', account)
      await actor(panel, 'Reçu de (acteur)', payer)
      await submit(panel)
    },
    async declareTransfer({ from, to, amount, on }) {
      const panel = await declaring('Virement', on, amount)
      await choose(panel, 'Compte débité', from)
      await choose(panel, 'Vers le compte', to)
      await submit(panel)
    },
    async declareSharedExpense({ account, amount, payee, on, shares, refundedNow }) {
      const panel = await declaring('Dépense', on, amount)
      await choose(panel, 'Compte débité', account)
      await actor(panel, 'Payé à (acteur)', payee)
      await stateShares(panel, shares)
      if (refundedNow) await panel.getByRole('checkbox', { name: /^déjà remboursé/ }).check()
      await submit(panel)
    },
    async declareRefund({ account, amount, debtor, on, refunds }) {
      const panel = await declaring('Revenu', on, amount)
      await choose(panel, 'Compte crédité', account)
      await actor(panel, 'Reçu de (acteur)', debtor)
      await panel.getByRole('button', { name: 'Relier à ce qu’il rembourse ou couvre' }).click()
      // The field searches the whole history: the expense is found by its payee.
      await link(panel, {
        field: 'Rembourse',
        search: refunds.counterparty,
        group: 'Trouvés',
        option: new RegExp(`^${escaped(refunds.counterparty)} · .* le ${escaped(shortDate(refunds.on))}$`),
      })
      await submit(panel)
    },
    async declareClaimPayment({ account, amount, payer, on, claim: { expense, debtor } }) {
      const panel = await declaring('Revenu', on, amount)
      await choose(panel, 'Compte crédité', account)
      await actor(panel, 'Reçu de (acteur)', payer)
      await panel.getByRole('button', { name: 'Relier à ce qu’il rembourse ou couvre' }).click()
      const { counterparty, on: day } = expense
      await link(panel, {
        field: 'Rembourse',
        search: debtor,
        group: 'En attente',
        option: new RegExp(
          `^${escaped(debtor)} doit .* · ${escaped(counterparty)} du ${escaped(shortDate(day))}$`,
        ),
      })
      return refusalOf(submit(panel))
    },
    async linkRefund({ refund, refunds }) {
      // From the expense: its panel takes the incomes that already came in.
      const panel = await correcting(refunds)
      await panel.getByRole('button', { name: 'Relier un revenu déjà reçu' }).click()
      await link(panel, {
        field: 'Revenu déjà reçu',
        search: refund.counterparty,
        group: 'Trouvés',
        option: new RegExp(`^${escaped(refund.counterparty)} · .* le ${escaped(shortDate(refund.on))}$`),
      })
      await panel.getByRole('button', { name: 'Enregistrer' }).click()
      await corrected(panel)
    },
    async correctMovementAmount({ movement, amount }) {
      const panel = await correcting(movement)
      await panel.getByRole('textbox', { name: 'Montant' }).fill(typed(amount))
      await panel.getByRole('button', { name: 'Enregistrer' }).click()
      await corrected(panel)
    },
    async deleteMovement(movement) {
      const panel = await correcting(movement)
      await panel.getByRole('button', { name: 'Supprimer', exact: true }).click()
      const confirm = page.getByRole('alertdialog', { name: 'Supprimer ce mouvement ?' })
      await confirm.getByRole('button', { name: 'Supprimer', exact: true }).click()
      // The confirmation holds the refusal; on success it closes, then the panel.
      await settle(confirm)
      await panel.waitFor({ state: 'detached' })
    },
    unlinkRefund: (refund) => detach(ctx, refund, 'remboursement'),
    async readNetSpent({ payee, month }) {
      await visit(`/analysis?period=month&ref=${month}&by=actor`)
      const ranking = page.getByRole('region', { name: 'Dépenses par acteur' })
      await ranking.waitFor()
      // Each actor of the ranking reads "<name>, <net>, <share of the month>",
      // the net rounded to the euro by the screen.
      const row = ranking.getByRole('button', { name: new RegExp(`^${escaped(payee)}, `) })
      if ((await row.count()) === 0) return moneyOf('0 €')
      const label = (await row.first().getAttribute('aria-label')) ?? (await row.first().innerText())
      return moneyOf(label.slice(payee.length + 2).split(', ')[0] as string)
    },
    async readListedReturns({ counterparty, on }) {
      await openMovements({ from: on, to: on })
      const opener = page.getByRole('button', {
        name: new RegExp(`^Ouvrir ${escaped(shortDate(on))} · ${escaped(counterparty)} · `),
      })
      const said = await page.getByRole('row').filter({ has: opener }).innerText()
      const amount = `(${AMOUNT.source})`
      // Under the amount, one line per share that is over: "Alex a remboursé
      // 30,00 € le 08/06/26", or "Alex : 10,00 € sur 30,00 €, abandonné".
      const over = [
        ...said.matchAll(new RegExp(` a remboursé ${amount} le `, 'g')),
        ...said.matchAll(new RegExp(` : ${amount} sur ${AMOUNT.source}, abandonné`, 'g')),
      ]
      const refunded = over.reduce((sum, m) => sum + Number(moneyOf(m[1] as string).amount), 0)
      const drawn = said.match(new RegExp(`dont ${amount} pris sur la réserve`))
      return {
        ...(over.length > 0 ? { refunded: eur(refunded.toFixed(2)) } : {}),
        ...(drawn ? { drawn: moneyOf(drawn[1] as string) } : {}),
      }
    },
    async readMovements(filter) {
      await openMovements(filter)
      while (await showMore());
      return readLines()
    },
    async readFirstMovements(filter) {
      await openMovements(filter)
      return readLines()
    },
    async readNextMovements() {
      const shown = await lines.count()
      return (await showMore()) ? readLines(shown) : []
    },
    async readMovementLinks({ counterparty, on }) {
      await visit('/movements')
      await page
        .getByRole('button', {
          name: new RegExp(`^Ouvrir ${escaped(shortDate(on))} · ${escaped(counterparty)} · `),
        })
        .click()
      const panel = page.getByRole('dialog', { name: counterparty })
      await panel.getByRole('button', { name: 'Corriger' }).waitFor()
      const facts = await panel.evaluate((dialog) =>
        Object.fromEntries(
          [...dialog.querySelectorAll('dt')].map((dt) => [
            dt.textContent ?? '',
            dt.nextElementSibling?.textContent ?? '',
          ]),
        ),
      )
      const activity = facts['Activité']
      const invoice = facts['Règle la facture']
      const box = panel.locator('a[href*="?commitment="]')
      const commitment =
        (await box.count()) > 0 ? await box.locator('span span').first().innerText() : undefined
      // An occurrence says where it comes from in its commitment's box.
      const occurrence =
        (await panel.getByRole('heading', { name: 'Échéance de', exact: true }).count()) > 0 ||
        (await panel.getByText('Ce mouvement vient d’une échéance confirmée.').count()) > 0
      const adjustment = (await panel.getByText('Ce mouvement est un ajustement de pointage.').count()) > 0
      return {
        ...(activity && activity !== 'aucune' ? { activity } : {}),
        ...(commitment ? { commitment } : {}),
        ...(invoice ? { invoice } : {}),
        ...(occurrence
          ? { origin: 'commitment' as const }
          : adjustment
            ? { origin: 'balanceCheck' as const }
            : {}),
      }
    },
  }
}
