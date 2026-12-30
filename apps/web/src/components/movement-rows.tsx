'use client'

import type { MovementSortField } from '@abacus/application/vocabulary'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { MovementOpener } from '@/components/movement-opener'
import { type Page, type ReadPage, ShowMore, usePages } from '@/components/show-more'
import { SortButton, SortHead } from '@/components/sort'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useFormat } from '@/lib/format'
import type { MovementRow, MovementSelection } from '@/lib/movement-rows'
import type { Sorter } from '@/lib/sort'

/**
 * The movements of a selection after a place in its list. Posted, although it
 * only reads: that place holds the name the list is sorted on there, and an
 * address is kept by the browser and written in logs.
 */
export const movementsOf =
  (selection: MovementSelection): ReadPage<MovementRow> =>
  async (after, limit, signal) => {
    const response = await fetch('/api/movements', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...selection, after: after || undefined, limit }),
      signal,
    })
    if (!response.ok) throw new Error(`movements: ${response.status}`)
    return await response.json()
  }

function MoreMovements({ pages, total }: { pages: ReturnType<typeof usePages<MovementRow>>; total: number }) {
  const t = useTranslations('movements.list')
  if (!pages.more) return null
  return (
    <ShowMore
      pages={pages}
      label={t('more', { shown: pages.rows.length, total })}
      pendingLabel={t('loadingMore')}
      failedLabel={t('moreFailed')}
    />
  )
}

/**
 * The ledger, on what the page read of it and what is asked for after. Give it
 * the selection as its key: another selection is another list.
 */
export function MovementList({
  selection,
  sorter,
  first,
  total,
}: {
  selection: MovementSelection
  sorter: Sorter<MovementSortField>
  first: Page<MovementRow>
  /** How many movements the whole selection holds. */
  total: number
}) {
  const t = useTranslations('movements')
  const pages = usePages(first, movementsOf(selection))
  // A column that would be empty on every row says nothing: what is owed only
  // takes its place in the table when a row shown holds a live claim.
  const owedInList = pages.rows.some((m) => owedOn(m).length > 0)

  if (pages.rows.length === 0)
    return <p className="py-8 text-center text-[13px] text-faint">{t('list.empty')}</p>
  return (
    <>
      {/* Columns follow the room the table has, not the screen: the docked
          panel narrows it as much as a tablet does. What qualifies a line then
          passes under its name rather than squeezing it, the date last, on a
          phone (DESIGN.md § Composition). */}
      <div className="@container">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <SortHead
                sorter={sorter}
                field="date"
                label={t('fields.date')}
                className="hidden w-20 @md:table-cell"
              />
              <TableHead
                aria-sort={
                  sorter.current.field === 'counterparty'
                    ? sorter.current.direction === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : 'none'
                }
              >
                {/* Without its column the date keeps its sort here, the
                    button announcing its own order. */}
                {/* Joined to the name it now sits under, and first: the
                    name's chevron, reserved until hovered, then ends the
                    group instead of opening a gap that reads as a
                    column of its own. */}
                <span className="flex items-center gap-1.5">
                  <SortButton sorter={sorter} field="date" label={t('fields.date')} className="@md:hidden" />
                  <span aria-hidden className="text-faint @md:hidden">
                    ·
                  </span>
                  <SortButton sorter={sorter} field="counterparty" label={t('fields.counterparty')} />
                </span>
              </TableHead>
              <SortHead
                sorter={sorter}
                field="account"
                label={t('fields.account')}
                className="hidden @2xl:table-cell"
              />
              <SortHead
                sorter={sorter}
                field="category"
                label={t('fields.category')}
                className="hidden @2xl:table-cell"
              />
              {/* Not sortable: the column only exists while the list
                  holds a live claim, so an order resting on it would come
                  and go with the filters. */}
              {owedInList && (
                <TableHead className="hidden w-28 text-right @3xl:table-cell">{t('list.owed')}</TableHead>
              )}
              <SortHead
                sorter={sorter}
                field="amount"
                label={t('fields.amount')}
                className="w-28 text-right"
              />
            </TableRow>
          </TableHeader>
          <TableBody>
            {pages.rows.map((m) => (
              <Row key={m.id} movement={m} owedInList={owedInList} />
            ))}
          </TableBody>
        </Table>
      </div>
      <MoreMovements pages={pages} total={total} />
    </>
  )
}

/**
 * What is still owed on a movement, person by person. Not the same as "was an
 * advance": a share that came back in full has nothing left to announce.
 */
const owedOn = ({ shares }: MovementRow) =>
  shares
    .filter(({ state }) => state === 'open')
    .map(({ debtor, amount, refunded }) => ({
      debtor,
      remaining: Math.round((Number(amount) - Number(refunded)) * 100) / 100,
    }))

function Row({ movement: m, owedInList }: { movement: MovementRow; owedInList: boolean }) {
  const t = useTranslations('movements')
  const format = useFormat()
  const isTransfer = m.kind === 'transfer'
  const isIncome = m.kind === 'income'
  const account = m.account ?? t('list.internalTransfer')
  const category = m.category
  const card = m.card && (
    // Leads to the card: a click on it does not open the movement.
    <Link
      href={`/accounts/cards/${m.card.id}?from=movements`}
      className="text-[11px] text-faint transition-colors hover:text-primary"
    >
      {t('list.card', { name: m.card.name })}
    </Link>
  )
  const owed = owedOn(m)
  // A share no longer live is history: told under the amount, quieter than one
  // still owed, which is work to do.
  const closedClaims = m.shares.flatMap(({ debtor, amount, refunded, state, lastRefundedOn }) => {
    if (state === 'settled')
      return [
        t('list.claimSettled', {
          debtor,
          amount: format.eur(refunded, 2),
          date: format.date(lastRefundedOn!),
        }),
      ]
    if (state === 'written_off')
      return [
        t('list.claimWrittenOff', { debtor, refunded: format.eur(refunded, 2), owed: format.eur(amount, 2) }),
      ]
    return []
  })
  return (
    // The whole row opens the movement; the open one is washed.
    <TableRow
      data-movement-row
      className="cursor-pointer has-focus-visible:bg-muted/50 has-[[aria-current=true]]:bg-secondary has-[[aria-current=true]]:hover:bg-secondary"
    >
      <TableCell className="hidden font-mono text-[11.5px] text-faint @md:table-cell">
        {format.date(m.happenedOn)}
        {/* Only when it differs from the date's own month: the
            arrow is there to be noticed, not to repeat. */}
        {m.accrualMonth && (
          <span
            className="block text-[10.5px] text-primary"
            title={t('list.accruedIn', { month: format.month(m.accrualMonth) })}
          >
            → {format.month(m.accrualMonth)}
          </span>
        )}
        {/* The date above is the debit of the card's statement: the
            expected one while it waits, in no balance until then. */}
        {m.purchasedOn && (
          <span
            className="block text-[10.5px]"
            title={m.awaitingDebit ? t('list.purchaseAwaitingDebit') : t('list.purchaseDebited')}
          >
            {t('list.purchasedOn', { date: format.date(m.purchasedOn) })}
            {m.awaitingDebit && <span className="block">{t('list.expected')}</span>}
          </span>
        )}
      </TableCell>
      <TableCell className="max-w-0">
        {/* A transfer wraps rather than lose its destination,
            the fact that tells two transfers apart. The cell
            is nowrap, so wrapping is turned back on here. */}
        <MovementOpener
          id={m.id}
          label={`${format.date(m.happenedOn)} · ${m.counterparty} · ${format.eur(Number(m.amount), 2)}`}
          className={`text-[13px] ${isTransfer ? 'break-words whitespace-normal' : 'truncate'}`}
        >
          {m.counterparty}
        </MovementOpener>
        {/* The category before the account: it is what tells
            two lines on the same account apart, and the end of
            the line is what gets cut. */}
        <span className="block truncate text-[11.5px] text-faint @2xl:hidden">
          <span className="font-mono text-[11px] @md:hidden">{format.date(m.happenedOn)} · </span>
          {category && `${category} · `}
          {account}
          {card && <> · {card}</>}
        </span>
        {(m.accrualMonth || m.purchasedOn) && (
          <span className="block truncate font-mono text-[10.5px] text-faint @md:hidden">
            {m.accrualMonth && <span className="text-primary">→ {format.month(m.accrualMonth)}</span>}
            {m.accrualMonth && m.purchasedOn && ' · '}
            {m.purchasedOn &&
              t(m.awaitingDebit ? 'list.purchasedOnExpected' : 'list.purchasedOn', {
                date: format.date(m.purchasedOn),
              })}
          </span>
        )}
        {/* A refund says what it pays back: the share, by name. */}
        {m.paysBack && (
          <span className="block truncate text-[11px] text-faint">
            {t('list.paysBack', { what: m.paysBack })}
          </span>
        )}
        {/* Money received for a commitment says which one it feeds. */}
        {m.receivedFor && (
          <span className="block truncate text-[11px] text-faint">
            {t('list.receivedFor', { what: m.receivedFor })}
          </span>
        )}
        {m.note && <span className="block truncate text-[11px] text-faint">{m.note}</span>}
      </TableCell>
      <TableCell className="hidden text-[12px] text-muted-foreground @2xl:table-cell">
        {account}
        {card && <span className="block">{card}</span>}
      </TableCell>
      <TableCell className="hidden text-[12px] text-muted-foreground @2xl:table-cell">{category}</TableCell>
      {owedInList && (
        <TableCell className="hidden text-right @3xl:table-cell">
          {owed.map((o) => (
            <span key={o.debtor} className="block">
              <span className="block font-mono text-[12.5px] tabular text-primary">
                {format.eur(o.remaining, 2)}
              </span>
              <span className="block truncate text-[11px] text-faint">{o.debtor}</span>
            </span>
          ))}
        </TableCell>
      )}
      <TableCell
        className={`text-right font-mono text-[13px] tabular ${
          isIncome ? 'text-good' : isTransfer ? 'text-faint' : ''
        }`}
      >
        {isIncome ? '+' : isTransfer ? '' : '−'}
        {format.eur(Number(m.amount), 2)}
        {m.original && (
          <span className="block text-[11px] font-normal text-faint">
            {format.money(m.original.amount, m.original.currency)}
          </span>
        )}
        {/* Without its column, what is owed keeps a place by the
            amount it is part of, never on the note's line. */}
        {owed.map((o) => (
          <span key={o.debtor} className="block font-sans text-[11px] font-normal text-primary @3xl:hidden">
            {t('list.owes', { debtor: o.debtor, amount: format.eur(o.remaining, 2) })}
          </span>
        ))}
        {/* Part of it was paid from money received ahead: said by the
            amount it comes off, the way a refund is. */}
        {m.drawn && (
          <span className="block font-sans text-[11px] font-normal text-faint">
            {t('list.drawnFromReserve', { amount: format.eur(Number(m.drawn), 2) })}
          </span>
        )}
        {closedClaims.map((line) => (
          <span key={line} className="block font-sans text-[11px] font-normal text-faint">
            {line}
          </span>
        ))}
        {/* Under the amount, because that is what it qualifies:
            this figure is in no total above and in no analysis. */}
        {m.ghost && (
          <span className="block text-[11px] font-normal text-faint" title={t('list.ghostHint')}>
            {t('list.ghost')}
          </span>
        )}
      </TableCell>
    </TableRow>
  )
}

/**
 * What an immediate card paid, the latest first, on what the page read of it
 * and what is asked for after.
 */
export function PurchaseList({
  cardId,
  first,
  total,
}: {
  cardId: string
  first: Page<MovementRow>
  total: number
}) {
  const pages = usePages(first, movementsOf({ cardId }))
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col divide-y divide-border/70 border-b border-border">
        {byPurchaseDay(pages.rows).map((m) => (
          <PurchaseRow key={m.id} movement={m} />
        ))}
      </div>
      <MoreMovements pages={pages} total={total} />
    </div>
  )
}

/** The day the person knows: with a deferred card, that of the purchase and not of its debit. */
const purchaseDay = (m: MovementRow) => m.purchasedOn ?? m.happenedOn

/**
 * The latest purchase first. The ledger lists by the day the money moved, which
 * is one and the same for a whole statement.
 */
export const byPurchaseDay = (rows: MovementRow[]) =>
  [...rows].sort((a, b) => purchaseDay(b).localeCompare(purchaseDay(a)))

/** A purchase on the page of its card, which its account and its card need not name. */
export function PurchaseRow({ movement: m }: { movement: MovementRow }) {
  const format = useFormat()
  const income = m.kind === 'income'
  const day = format.date(purchaseDay(m))
  return (
    // The whole row opens the purchase, as a row of the ledger does.
    <div
      data-movement-row
      className="flex cursor-pointer items-center gap-3 py-2.5 transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50 has-[[aria-current=true]]:bg-secondary"
    >
      <span className="w-20 shrink-0 font-mono text-[11.5px] text-faint">{day}</span>
      <div className="flex min-w-0 flex-1 flex-col">
        <MovementOpener
          id={m.id}
          label={`${day} · ${m.counterparty} · ${format.eur(Number(m.amount), 2)}`}
          className="truncate text-[13px]"
        >
          {m.counterparty}
        </MovementOpener>
        {m.note && <span className="truncate text-[11px] text-faint">{m.note}</span>}
      </div>
      <span className="hidden w-40 truncate text-[12px] text-muted-foreground md:block">{m.category}</span>
      <span className={`w-24 shrink-0 text-right font-mono text-[13px] tabular ${income ? 'text-good' : ''}`}>
        {income ? '+' : '−'}
        {format.eur(Number(m.amount), 2)}
      </span>
    </div>
  )
}
