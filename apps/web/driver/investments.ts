import type {
  AssetNature,
  DeclaredOperation,
  Mass,
  Money,
  OperationChanges,
  OperationRef,
  OperationType,
  Steps,
} from '@abacus/use-case-language'
import type { Locator } from 'playwright'
import { longDay, moneyOf, refusalOf, typed, type WebContext } from './context.ts'

const TYPES: Record<OperationType, string> = {
  buy: 'Achat',
  sell: 'Vente',
  dividend: 'Dividende',
  fee: 'Frais',
}

const NATURES: Record<AssetNature, string> = {
  equity: 'Actions',
  fund: 'Fonds',
  bond: 'Obligations',
  real_estate: 'Immobilier',
  other: 'Autre',
}

/** The masses as the positions name them: those, and the one a market says by itself. */
const MASSES: Record<string, Mass['nature']> = {
  ...Object.fromEntries(Object.entries(NATURES).map(([nature, label]) => [label, nature as AssetNature])),
  Crypto: 'crypto',
}

/** How many operations the screen lists at most, whatever their order. */
const LISTED = 30

/** "12,5" or "1 000" as the screen formats a number, back to a decimal string. */
function decimalOf(text: string): string {
  const cleaned = text
    .replace(/[\s  ]/g, '')
    .replace('−', '-')
    .replace(',', '.')
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) throw new Error(`not a number: "${text}"`)
  return String(Number(cleaned))
}

/** "↑ +200,00 €" as a gain reads, back to an amount. */
const gainOf = (text: string) => moneyOf(text.replace(/[↑↓+]/g, ''))

/** An amount, or the dash of what has no price. */
const orNull = (text: string, read: (t: string) => Money = moneyOf) => (text === '—' ? null : read(text))

/** "01/06/26", the journal's short date, back to a day. */
function dayOf(text: string): string {
  const [day, month, year] = text.trim().split('/')
  return `20${year}-${month}-${day}`
}

/** Whether a day written YYYY-MM-DD exists. */
function isDay(day: string): boolean {
  const date = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day)
}

/** A day as the journal writes it. */
function shortDay(day: string): string {
  const [year, month, date] = day.split('-')
  return `${date}/${month}/${year!.slice(2)}`
}

/** The name the panel tags an amount with, by operation type. */
function amountLabel(type: OperationType): string {
  if (type === 'buy') return 'Montant débité, frais compris'
  if (type === 'sell') return 'Montant crédité'
  if (type === 'dividend') return 'Montant reçu'
  return 'Montant des frais'
}

export function investmentsSteps({ page, visit, pickDate, settle }: WebContext): Partial<Steps> {
  /** Types a query in a search field and waits for the market's answer to be drawn. */
  async function searchIn(panel: Locator, query: string): Promise<void> {
    const answered = page.waitForResponse((r) => r.url().includes('/api/instruments/search'))
    await panel.locator('[cmdk-input]').fill(query)
    await answered
    // The answer is in; one frame for the list to be drawn from it.
    await page.waitForTimeout(100)
  }

  /** A holding's own page, reached from its line in the positions. */
  async function openAssetPage(asset: string): Promise<void> {
    await visit('/investments')
    await page.locator('a[href^="/investments/"]').filter({ hasText: asset }).first().click()
    await page.waitForURL(/\/investments\/[^/?]+/)
  }

  /** A figure of the page, by the word that names it: what it shows, then the lines under it. */
  async function figure(name: string): Promise<[string, ...string[]]> {
    const label = page
      .getByRole('main')
      .locator('p')
      .filter({ hasText: new RegExp(`^${name}$`) })
    await label.waitFor()
    return (await label.locator('xpath=../following-sibling::p').allTextContents()) as [string, ...string[]]
  }

  async function openFollow(): Promise<Locator> {
    await visit('/investments')
    await page.getByRole('main').getByRole('button', { name: 'Suivre', exact: true }).click()
    return page.getByRole('dialog', { name: 'Suivre un actif' })
  }

  const menusOf = (ref: OperationRef) =>
    page.getByRole('button', { name: `Actions sur ${TYPES[ref.type]} du ${shortDay(ref.on)}`, exact: true })

  /** The menu button of an operation's row, told apart from its neighbours of the same day by its asset. */
  async function operationMenu(ref: OperationRef): Promise<Locator> {
    await visit('/investments')
    const buttons = menusOf(ref)
    const subject = ref.asset ?? 'frais de compte'
    for (const button of await buttons.all()) {
      const row = button.locator('xpath=ancestor::div[contains(concat(" ", @class, " "), " grid ")][1]')
      if ((await row.textContent())?.includes(subject)) return button
    }
    throw new Error(`no ${ref.type} of ${subject} on ${ref.on} in the journal`)
  }

  /** The operations the page lists, in its order. The page of an asset does not repeat its name. */
  async function listedOperations() {
    const block = page.getByRole('region', { name: 'Opérations' })
    const rows = await block.getByRole('button', { name: /^Actions sur / }).evaluateAll((buttons) =>
      buttons.map((button) => {
        const cells = [...(button.closest('div.grid')?.children ?? [])]
        const subject = cells[2]?.firstElementChild
        const note = subject?.querySelector('span')?.textContent ?? ''
        const figures = [...(cells[3]?.children ?? [])]
        return {
          day: cells[0]?.textContent ?? '',
          type: cells[1]?.textContent ?? '',
          asset: (subject?.textContent ?? '').slice(0, (subject?.textContent ?? '').length - note.length),
          quantity: figures[0]?.textContent ?? '',
          amount: figures[1]?.textContent ?? '',
        }
      }),
    )
    const types = Object.fromEntries(Object.entries(TYPES).map(([type, label]) => [label, type]))
    return rows.map((row) => ({
      type: types[row.type] as OperationType,
      ...(row.asset && row.asset !== 'frais de compte' ? { asset: row.asset } : {}),
      ...(row.quantity ? { quantity: decimalOf(row.quantity) } : {}),
      amount: moneyOf(row.amount),
      on: dayOf(row.day),
    }))
  }

  async function openOperation(): Promise<Locator> {
    await visit('/investments')
    await page.getByRole('button', { name: 'Déclarer une opération' }).click()
    return page.getByRole('dialog', { name: 'Opération' })
  }

  /** Whether an account takes no operation for being closed: the panel then does not offer it. */
  async function isClosedToOperations(account: string): Promise<boolean> {
    const panel = await openOperation()
    await panel.getByRole('combobox', { name: 'Compte' }).click()
    await page.getByRole('option').first().waitFor()
    if (await page.getByRole('option', { name: account, exact: true }).count()) return false
    await visit('/accounts')
    const closed = page.getByRole('region', { name: 'Clos', exact: true })
    if (await closed.getByText(account, { exact: true }).count()) return true
    throw new Error(`the panel does not offer "${account}", which is not closed`)
  }

  /**
   * Whether the calendar of the panel has that day: one that does not exist cannot
   * be picked there. Opened again, it shows the month of the day just picked.
   */
  async function isOnTheCalendar(day: string): Promise<boolean> {
    const panel = await openOperation()
    await pickDate(panel, 'Date', `${day.slice(0, 7)}-01`)
    await panel.getByRole('button', { name: 'Date' }).click()
    const calendar = page.locator('[data-slot="calendar"]')
    await calendar.waitFor()
    const [year, month, date] = day.split('-').map(Number) as [number, number, number]
    const named = new RegExp(`\\b${date} ${MONTHS[month - 1]} ${year}`)
    return (await calendar.getByRole('button', { name: named }).count()) > 0
  }

  async function declare(operation: DeclaredOperation): Promise<void> {
    const { account, type, asset, quantity, amount, unitPrice, on } = operation
    const panel = await openOperation()
    await panel.getByRole('tab', { name: TYPES[type], exact: true }).click()
    await panel.getByRole('combobox', { name: 'Compte' }).click()
    await page.getByRole('option', { name: account, exact: true }).click()
    if (asset) {
      // The panel opens on a known asset when there is one; its search
      // offers the known ones first, under their own heading.
      const change = panel.getByRole('button', { name: 'Changer' })
      const search = panel.locator('[cmdk-input]')
      await change.or(search).first().waitFor()
      if (await change.count()) await change.click()
      await search.fill(asset)
      await panel
        .getByRole('group', { name: 'Déjà à toi' })
        .getByRole('option')
        .filter({ hasText: asset })
        .first()
        .click()
    }
    await pickDate(panel, 'Date', on)
    if (quantity !== undefined)
      await panel.getByRole('textbox', { name: 'Quantité' }).fill(quantity.replace('.', ','))
    if (unitPrice) {
      await panel.getByRole('tab', { name: 'Prix unitaire', exact: true }).click()
      await panel.getByRole('textbox', { name: /^Prix (payé|reçu) par part$/ }).fill(typed(unitPrice))
    } else await panel.getByRole('textbox', { name: amountLabel(type) }).fill(typed(amount))
    await panel.getByRole('button', { name: 'Déclarer', exact: true }).click()
    await settle(panel)
  }

  /** The panel that corrects an operation, opened from the row that menu button is on. */
  async function openCorrection(ref: OperationRef, menu: Locator): Promise<Locator> {
    await menu.click()
    await page.getByRole('menuitem', { name: 'Corriger' }).click()
    return page.getByRole('dialog', { name: `${TYPES[ref.type]} · ${ref.asset ?? 'frais de compte'}` })
  }

  /** Moves the operation a panel corrects to an account, when the panel offers it. */
  async function moveTo(panel: Locator, account: string): Promise<boolean> {
    await panel.getByRole('combobox', { name: 'Compte' }).click()
    await page.getByRole('option').first().waitFor()
    const option = page.getByRole('option', { name: account, exact: true })
    if (!(await option.count())) return false
    await option.click()
    return true
  }

  async function correct(ref: OperationRef, changes: OperationChanges): Promise<void> {
    const { account, amount, quantity, on } = changes
    let panel = await openCorrection(ref, await operationMenu(ref))
    if (account && !(await moveTo(panel, account))) {
      // The journal offers the accounts still open, the page of an asset the closed ones too.
      if (!ref.asset) throw new Error(`the panel does not offer "${account}"`)
      await openAssetPage(ref.asset)
      panel = await openCorrection(ref, menusOf(ref).first())
      if (!(await moveTo(panel, account))) throw new Error(`no panel offers "${account}"`)
    }
    if (on) await pickDate(panel, 'Date', on)
    if (quantity !== undefined)
      await panel.getByRole('textbox', { name: 'Quantité' }).fill(quantity.replace('.', ','))
    if (amount) await panel.getByRole('textbox', { name: 'Montant' }).fill(typed(amount))
    await panel.getByRole('button', { name: 'Enregistrer' }).click()
    await settle(panel)
  }

  async function remove(ref: OperationRef): Promise<void> {
    await (await operationMenu(ref)).click()
    await page.getByRole('menuitem', { name: 'Supprimer' }).click()
    const dialog = page.getByRole('alertdialog')
    await dialog.getByRole('button', { name: 'Supprimer', exact: true }).click()
    await settle(dialog)
  }

  async function forget(asset: string): Promise<void> {
    await visit('/investments')
    await page.getByRole('button', { name: `Actions sur ${asset}`, exact: true }).click()
    await page.getByRole('menuitem', { name: 'Arrêter de suivre' }).click()
    const dialog = page.getByRole('alertdialog')
    await dialog.getByRole('button', { name: 'Arrêter', exact: true }).click()
    await settle(dialog)
  }

  return {
    async searchInstruments(query) {
      const panel = await openFollow()
      await searchIn(panel, query)
      const hits = await panel.locator('[cmdk-item][data-value^="new:"]').evaluateAll((items) =>
        items.map((item) => ({
          name: item.querySelector('.truncate')?.textContent ?? '',
          ticker: (item.getAttribute('data-value') ?? '').slice('new:'.length),
          price: item.querySelector('.tabular')?.textContent ?? '',
        })),
      )
      return hits.map((hit) => {
        const [number, currency] = hit.price.trim().split(/\s(?=[A-Za-z]+$)/) as [string, string]
        return {
          name: hit.name,
          ticker: hit.ticker,
          price: { amount: Number(decimalOf(number)).toFixed(2), currency },
        }
      })
    },
    async followInstrument({ query, ticker, as }) {
      const panel = await openFollow()
      await searchIn(panel, query)
      await panel.locator(`[cmdk-item][data-value="new:${ticker}" i]`).click()
      await panel.getByRole('textbox', { name: 'Sous quel nom' }).fill(as)
      await panel.getByRole('button', { name: 'Suivre', exact: true }).click()
      await settle(panel)
    },
    async followUnquotedAsset({ name, nature }) {
      const panel = await openFollow()
      await panel.getByRole('button', { name: /Aucune source ne le cote/ }).click()
      await panel.getByRole('textbox', { name: 'Sous quel nom' }).fill(name)
      await panel.getByRole('combobox', { name: 'Nature' }).click()
      await page.getByRole('option', { name: NATURES[nature], exact: true }).click()
      await panel.getByRole('button', { name: 'Suivre', exact: true }).click()
      await settle(panel)
    },
    async renameAsset({ asset, to }) {
      await visit('/investments')
      await page
        .getByRole('button', { name: `Actions sur ${asset}`, exact: true })
        .first()
        .click()
      await page.getByRole('menuitem', { name: 'Renommer' }).click()
      const panel = page.getByRole('dialog', { name: asset })
      await panel.getByRole('textbox', { name: 'Nom' }).fill(to)
      await panel.getByRole('button', { name: 'Enregistrer' }).click()
      await settle(panel)
    },
    stopFollowing: forget,
    proposeStopFollowing: (asset) => refusalOf(forget(asset)),
    async refreshPrices() {
      // Prices are refreshed as the screen is read.
      await visit('/investments')
    },
    async readFollowedAssets() {
      await visit('/investments')
      const block = page.getByRole('region', { name: 'Suivis' })
      if ((await block.count()) === 0) return []
      const rows = await block.getByRole('button', { name: /^Actions sur / }).evaluateAll((buttons) =>
        buttons.map((button) => ({
          name: (button.getAttribute('aria-label') ?? button.textContent ?? '').replace(/^Actions sur /, ''),
          price: button.parentElement?.querySelector('.tabular')?.textContent ?? '',
        })),
      )
      return rows.map((row) => ({ name: row.name, price: row.price === '—' ? null : moneyOf(row.price) }))
    },
    recordOperation: declare,
    async proposeOperation(operation) {
      if (await isClosedToOperations(operation.account)) return 'account_closed'
      if (!isDay(operation.on) && !(await isOnTheCalendar(operation.on))) return 'bad_day'
      return await refusalOf(declare(operation))
    },
    correctOperation: correct,
    proposeCorrection: (ref, changes) => refusalOf(correct(ref, changes)),
    deleteOperation: remove,
    proposeDeletion: (ref) => refusalOf(remove(ref)),
    async readOperations({ sort, limit } = {}) {
      if (limit !== undefined && limit !== LISTED)
        throw new Error(`the screen lists ${LISTED} operations at most, never ${limit}`)
      await visit(sort ? `/investments?operations=${sort}` : '/investments')
      const operations = await listedOperations()
      if (limit === undefined && operations.length === LISTED)
        throw new Error(`the screen lists ${LISTED} operations at most: some may be missing`)
      return operations
    },
    async readPositions(sort) {
      await visit(sort ? `/investments?positions=${sort}` : '/investments')
      const block = page.getByRole('region', { name: 'Positions' })
      if ((await block.count()) === 0) return []
      const rows = await block.locator('a[href^="/investments/"]').evaluateAll((links) =>
        links.map((link) => {
          const cells = [...(link.parentElement?.children ?? [])]
          const figures = [...(cells[3]?.children ?? [])]
          return {
            asset: link.firstElementChild?.textContent ?? '',
            account: link.querySelector('span > span.text-muted-foreground')?.textContent,
            averageCost: link.textContent ?? '',
            quantity: cells[1]?.textContent ?? '',
            price: cells[2]?.textContent ?? '',
            value: figures[0]?.textContent ?? '',
            gain: figures[1]?.textContent ?? '',
          }
        }),
      )
      return rows.map((row) => {
        const averageCost = row.averageCost.match(/PRU ([^€]+€)/)?.[1]
        if (!averageCost) throw new Error(`no average cost on the line of ${row.asset}`)
        return {
          asset: row.asset,
          ...(row.account ? { account: row.account } : {}),
          quantity: decimalOf(row.quantity),
          averageCost: moneyOf(averageCost),
          price: orNull(row.price),
          value: orNull(row.value),
          gain: orNull(row.gain, gainOf),
        }
      })
    },
    async readMasses() {
      await visit('/investments')
      const masses = await page
        .getByRole('region', { name: 'Positions' })
        .locator('details')
        .evaluateAll((folds) =>
          folds.map((fold) => {
            const header = fold.querySelector('summary')
            const [label, note] = [...(header?.querySelectorAll('.truncate') ?? [])]
            const links = [...fold.querySelectorAll('a[href^="/investments/"]')]
            // A mass of one line has no total of its own: its line says it.
            const row = links.length > 1 ? header : links[0]?.parentElement
            const [value, gain] = [...(row?.children[3]?.children ?? [])]
            return {
              label: label?.textContent ?? '',
              note: note?.textContent ?? '',
              assets: links.map((link) => link.firstElementChild?.textContent ?? ''),
              value: value?.textContent ?? '',
              gain: gain?.textContent ?? '',
            }
          }),
        )
      return masses.map(({ label, note, assets, value, gain }) => {
        const nature = MASSES[label]
        if (!nature) throw new Error(`no nature is called "${label}"`)
        return {
          nature,
          assets,
          value: orNull(value),
          gain: orNull(gain, gainOf),
          unpriced: Number(note.match(/^(\d+) sans cours/)?.[1] ?? 0),
        }
      })
    },
    async readPerformance() {
      await visit('/investments')
      return orNull((await figure('Performance'))[0], gainOf)
    },
    async readAsset(asset) {
      await visit('/investments')
      const lines = page
        .locator('a[href^="/investments/"]')
        .filter({ has: page.getByText(asset, { exact: true }) })
      if (!(await lines.count())) throw new Error(`no account holds "${asset}"`)
      await openAssetPage(asset)
      await page.getByRole('heading', { level: 1, name: asset, exact: true }).waitFor()
      // "↑ 74 € de plus-value latente…" when it has a price, then "5 × 154,80 €".
      const [value, ...under] = await figure('Valorisation')
      const [quantity, price] = under.at(-1)!.split(' × ') as [string, string]
      const gain = under.length > 1 ? under[0]!.match(/^(?:([↑↓]) ([^€]+€)|stable) /) : null
      if (under.length > 1 && !gain) throw new Error(`not a gain: "${under[0]}"`)
      const [costBasis, averageCost] = await figure('Prix de revient')
      return {
        quantity: decimalOf(quantity),
        averageCost: moneyOf(averageCost!.match(/^PRU ([^€]+€)/)![1]!),
        costBasis: moneyOf(costBasis),
        price: orNull(price),
        value: orNull(value),
        gain: gain && moneyOf(`${gain[1] === '↓' ? '-' : ''}${gain[2] ?? '0 €'}`),
        operations: await listedOperations(),
      }
    },
    async readInvestmentAccounts() {
      await visit('/investments')
      const block = page.getByRole('region', { name: 'Comptes' })
      const figures = await block
        .locator('div.flex.min-w-0.flex-col')
        .evaluateAll((items) =>
          items.map((item) => [...item.querySelectorAll(':scope p')].map((p) => p.textContent ?? '')),
        )
      return figures.map(([account = '', value = '', note = '']) => {
        const worth = moneyOf(value)
        // The cash is said beside the worth: in hand, still to fund, or the
        // whole worth when nothing is held.
        const inCash = note.match(/^(.+€) en espèces$/)?.[1]
        const toFund = note.match(/^(.+€) à alimenter$/)?.[1]
        const cash = inCash ? moneyOf(inCash) : toFund ? moneyOf(`-${toFund}`) : worth
        return { account, cash, value: worth }
      })
    },
    async readValuationHistory() {
      // The curve, read at its two ends the way a person reads it: by
      // pointing at them. Each reading has its own chart.
      const read = async (chart: 'value' | 'performance') => {
        await visit(`/investments?chart=${chart}`)
        const wrap = page.getByRole('region', { name: 'Évolution' }).getByRole('img').locator('xpath=..')
        const box = await wrap.boundingBox()
        if (!box) throw new Error('the valuation chart is not drawn')
        const tip = wrap.locator('div.pointer-events-none')
        const at = async (x: number) => {
          await page.mouse.move(x, box.y + box.height / 2)
          return (await tip.innerText()).split('\n').filter(Boolean)
        }
        return { first: await at(box.x + 2), last: await at(box.x + box.width - 2) }
      }
      const value = await read('value')
      const performance = await read('performance')
      const day = (lines: string[], performanceLines: string[]) => {
        const figure = (from: string[], name: string) => {
          const at = from.indexOf(name)
          if (at === -1) throw new Error(`no ${name} in the chart's tooltip: ${from.join(' | ')}`)
          return moneyOf(from[at + 1] as string)
        }
        return {
          on: dayFromLong(lines[0] as string),
          value: figure(lines, 'Valorisation'),
          contributions: figure(lines, 'Apports'),
          performance: figure(performanceLines, 'Performance'),
        }
      }
      return { first: day(value.first, performance.first), last: day(value.last, performance.last) }
    },
    async setAssetPrice({ asset, price, on }) {
      await openAssetPage(asset)
      await page.getByRole('button', { name: 'Saisir un cours' }).click()
      const panel = page.getByRole('dialog', { name: `Cours de ${asset}` })
      await panel.getByRole('textbox', { name: 'Cours (€)' }).fill(typed(price))
      await pickDate(panel, 'Date du cours', on)
      await panel.getByRole('button', { name: 'Enregistrer le cours' }).click()
      await settle(panel)
    },
    async readPriceHistory(asset) {
      await openAssetPage(asset)
      const chart = page.getByRole('region', { name: 'Cours' })
      const days = Number((await chart.getByText(/séances connues$/).innerText()).match(/^(\d+)/)?.[1])
      // The curve, read at its two ends by pointing at them.
      const wrap = chart.getByRole('img').locator('xpath=..')
      const box = await wrap.boundingBox()
      if (!box) throw new Error(`the price chart of "${asset}" is not drawn`)
      const at = async (x: number) => {
        await page.mouse.move(x, box.y + box.height / 2)
        const lines = (await wrap.locator('div.pointer-events-none').innerText()).split('\n').filter(Boolean)
        const line = lines.indexOf('Cours')
        if (line === -1) throw new Error(`no price in the chart's tooltip: ${lines.join(' | ')}`)
        return { on: longDay(lines[0] as string), price: moneyOf(lines[line + 1] as string) }
      }
      return { days, first: await at(box.x + 2), last: await at(box.x + box.width - 2) }
    },
  }
}

const MONTHS = [
  'janvier',
  'février',
  'mars',
  'avril',
  'mai',
  'juin',
  'juillet',
  'août',
  'septembre',
  'octobre',
  'novembre',
  'décembre',
]

/** "1 juin 2026", the tooltip's long date, back to a day. */
function dayFromLong(text: string): string {
  const [date, month, year] = text.trim().split(/\s+/) as [string, string, string]
  const index = MONTHS.indexOf(month.toLowerCase())
  if (index === -1) throw new Error(`not a date: "${text}"`)
  return `${year}-${String(index + 1).padStart(2, '0')}-${date.padStart(2, '0')}`
}
