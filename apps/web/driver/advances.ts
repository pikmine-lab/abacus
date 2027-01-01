import assert from 'node:assert/strict'
import type { Money, Steps } from '@abacus/use-case-language'
import type { Locator } from 'playwright'
import { writeLines } from './commitments.ts'
import { gestureRefusal, moneyOf, refusalOf, typed, type WebContext } from './context.ts'
import { AMOUNT, corrected, correctionRefusal, escaped, isoDay, shortDate } from './ledger.ts'

type ShareRef = Parameters<Steps['removeShare']>[0]
type ClaimRef = Pick<ShareRef, 'debtor'> & (Pick<ShareRef, 'expense'> | { financing: string })

/** A day as a date field shows it: "15 juin 2026". */
const longDate = (day: string) =>
  new Intl.DateTimeFormat('fr-FR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`))

/**
 * The claims still awaited are the card heading the movements, one line per
 * person and per thing advanced: its menu is named after both, and the line
 * around it carries what is owed, the plan's next payment and the refund's own
 * gesture.
 */
export function advancesSteps(ctx: WebContext): Partial<Steps> {
  const { page, visit, pickDate, settle, env } = ctx
  const claims = () => page.getByRole('region', { name: 'À récupérer' })
  const menuName = (claim: ClaimRef) =>
    'financing' in claim
      ? `Actions sur ${claim.debtor} · ${claim.financing} (financement)`
      : `Actions sur ${claim.debtor} · ${claim.expense.counterparty} du ${shortDate(claim.expense.on)}`

  /** The line of that claim, and its menu. */
  async function claimLine(share: ClaimRef): Promise<{ line: Locator; menu: Locator }> {
    await visit('/movements')
    const menu = claims().getByRole('button', { name: menuName(share), exact: true })
    const line = menu.locator('xpath=ancestor::div[.//button[normalize-space()="Remboursé"]][1]')
    return { line, menu }
  }

  /** What a claim was advanced on, as the card names it: an expense and its day, or a financing. */
  function advancedOn(name: string): { expense: ShareRef['expense'] } | { financing: string } {
    const [, counterparty, day] = name.match(/^(.+) du (\d\d\/\d\d\/\d\d)$/) ?? []
    if (counterparty && day) return { expense: { counterparty, on: isoDay(day) } }
    const [, financing] = name.match(/^(.+) \(financement\)$/) ?? []
    if (financing) return { financing }
    throw new Error(`a claim on neither an expense nor a financing: "${name}"`)
  }

  /** The claims on the card: who owes, on what, and what is left of it. */
  async function awaited() {
    await visit('/movements')
    await page.getByRole('heading', { name: 'Mouvements', level: 1 }).waitFor()
    if ((await claims().count()) === 0) return []
    const found = []
    for (const menu of await claims()
      .getByRole('button', { name: /^Actions sur / })
      .all()) {
      const name = (await menu.getAttribute('aria-label')) ?? ''
      const [, debtor, on] = name.match(/^Actions sur (.+?) · (.+)$/) ?? []
      if (!(debtor && on)) throw new Error(`not a claim: "${name}"`)
      const text = await menu
        .locator('xpath=ancestor::div[.//button[normalize-space()="Remboursé"]][1]')
        .innerText()
      const owes = text.match(new RegExp(`doit (${AMOUNT.source})`))
      if (!owes) throw new Error(`no amount owed on the claim "${name}": ${text}`)
      const day = '(\\d\\d/\\d\\d/\\d\\d)'
      const next = text.match(new RegExp(`prochain versement : (${AMOUNT.source}) le ${day}`))
      const late = text.match(new RegExp(`En retard de (${AMOUNT.source}) depuis le ${day}`))
      found.push({
        debtor,
        on: advancedOn(on),
        left: {
          remaining: moneyOf(owes[1] as string),
          ...(next ? { nextDue: { on: isoDay(next[2] as string), amount: moneyOf(next[1] as string) } } : {}),
          ...(late ? { late: { since: isoDay(late[2] as string), amount: moneyOf(late[1] as string) } } : {}),
        },
      })
    }
    return found
  }

  /**
   * Sends a plain form, whose action answers with the page refreshed, or
   * comes back to it with its refusal.
   */
  async function sent(submit: Locator): Promise<void> {
    await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && !!r.request().headers()['next-action']),
      submit.click(),
    ])
    await page.waitForLoadState('networkidle')
    const refusal = gestureRefusal(page)
    if (await refusal.count()) throw new Error(await refusal.innerText())
  }

  /** Opens a claim's plan, in the panel its menu opens. */
  async function planning(share: ShareRef): Promise<Locator> {
    const { menu } = await claimLine(share)
    await menu.click()
    await page.getByRole('menuitem', { name: /chéancier…$/ }).click()
    return page.getByRole('dialog', { name: `Quand ${share.debtor} rembourse` })
  }

  /** Opens the expense of a share, then its correction. */
  async function correcting({ expense }: ShareRef): Promise<Locator> {
    await visit('/movements')
    await page
      .getByRole('button', {
        name: new RegExp(`^Ouvrir ${escaped(shortDate(expense.on))} · ${escaped(expense.counterparty)} · `),
      })
      .click()
    await page
      .getByRole('dialog', { name: expense.counterparty })
      .getByRole('button', { name: 'Corriger' })
      .click()
    return page.getByRole('dialog', { name: 'Corriger le mouvement' })
  }

  /** Fills what came back of a claim, on its line: the button that sends it. */
  async function refunding({
    amount,
    on,
    ...share
  }: ClaimRef & { amount: Money; on: string }): Promise<Locator> {
    const { line, menu } = await claimLine(share)
    if (on !== env.today) {
      await menu.click()
      await page.getByRole('menuitem', { name: 'Revenu à une autre date…' }).click()
      await pickDate(line, longDate(env.today), on)
    }
    await line.getByRole('textbox', { name: `Montant remboursé par ${share.debtor}` }).fill(typed(amount))
    return line.getByRole('button', { name: 'Remboursé', exact: true })
  }

  return {
    async refundShare(refund) {
      await sent(await refunding(refund))
    },
    async refundShareTwice(refund) {
      const refunded = await refunding(refund)
      const answered = async () => {
        await refunded.dblclick()
        throw new Error(await gestureRefusal(page).innerText())
      }
      assert.equal(await refusalOf(answered()), 'advance_settled')
    },
    async removeShare(share) {
      const panel = await correcting(share)
      await panel.getByRole('button', { name: `Retirer la part de ${share.debtor}`, exact: true }).click()
      const confirm = page.getByRole('alertdialog', { name: `Retirer la part de ${share.debtor} ?` })
      await confirm.getByRole('button', { name: 'Retirer', exact: true }).click()
      // Done at once, outside the form: the confirmation closes on the answer,
      // then the share's box goes. Until then the dialog hides the panel.
      await confirm.waitFor({ state: 'detached' })
      const refusal = correctionRefusal(panel)
      await Promise.race([
        panel
          .getByRole('button', { name: `Retirer la part de ${share.debtor}`, exact: true })
          .waitFor({ state: 'detached' }),
        refusal.first().waitFor(),
      ])
      if (await refusal.count()) throw new Error((await refusal.allInnerTexts()).join(' ').trim())
    },
    async correctShare({ amount, ...share }) {
      const panel = await correcting(share)
      const box = panel
        .getByRole('button', { name: `Retirer la part de ${share.debtor}`, exact: true })
        .locator('xpath=ancestor::div[.//label][1]')
      await box.getByRole('textbox', { name: 'Sa part (€)' }).fill(typed(amount))
      await panel.getByRole('button', { name: 'Enregistrer' }).click()
      return refusalOf(corrected(panel))
    },
    async planShare({ count, firstDueOn, plan, ...share }) {
      const sheet = await planning(share)
      await sheet.getByRole('textbox', { name: 'Nombre d’échéances' }).fill(String(count))
      await pickDate(sheet, 'Première échéance', firstDueOn)
      if (plan) {
        await sheet.getByRole('button', { name: 'Ajuster chaque échéance' }).click()
        await writeLines(ctx, sheet, plan)
      }
      await sheet.getByRole('button', { name: 'Enregistrer l’échéancier' }).click()
      await sheet.waitFor({ state: 'detached' })
    },
    async proposeSharePlan({ count, firstDueOn, ...share }) {
      const sheet = await planning(share)
      await sheet.getByRole('textbox', { name: 'Nombre d’échéances' }).fill(String(count))
      await pickDate(sheet, 'Première échéance', firstDueOn)
      await sheet.getByRole('button', { name: 'Enregistrer l’échéancier' }).click()
      return refusalOf(settle(sheet))
    },
    async dropSharePlan(share) {
      const sheet = await planning(share)
      await sheet.getByRole('button', { name: 'Retirer l’échéancier' }).click()
      // The panel stays open on the claim without a plan: the plan it showed goes.
      await sheet.getByText('Échéancier actuel').waitFor({ state: 'detached' })
    },
    async writeOffShare(share) {
      const { menu } = await claimLine(share)
      await menu.click()
      await sent(page.getByRole('menuitem', { name: 'Solder : rien de plus ne reviendra' }))
    },
    async readOpenClaims() {
      return (await awaited()).flatMap(({ debtor, on, left }) =>
        'expense' in on ? [{ debtor, expense: on.expense, ...left }] : [],
      )
    },
    async readOpenFinancingClaims() {
      return (await awaited()).flatMap(({ debtor, on, left }) =>
        'financing' in on ? [{ debtor, financing: on.financing, ...left }] : [],
      )
    },
  }
}
