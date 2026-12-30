'use client'

import { ChevronRightIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useEffect, useRef, useState } from 'react'
import { byPurchaseDay, movementsOf, PurchaseRow } from '@/components/movement-rows'
import { type Page, ShowMore, usePages } from '@/components/show-more'
import type { MovementRow } from '@/lib/movement-rows'

/**
 * One statement of a card's page and the purchases it groups. The same native
 * `<details>` as the account rows and the position masses: a statement waiting
 * for its debit opens, since validating it is work to do and its purchases are
 * what the total is checked against; a validated one stays folded, a history
 * one opens on demand, and only then reads its purchases. They are all read, a
 * page after the other: they add up to the total above them, and their order,
 * by day of purchase, is only known once they are all there.
 *
 * The header carries the validation, which is not the fold's handle: clicking
 * it opens its dialog and leaves the statement as it was.
 */
export function StatementFold({
  statementId,
  open,
  first,
  header,
  figures,
}: {
  statementId: string
  open: boolean
  /** The purchases the page read: none yet for a statement that starts folded. */
  first: Page<MovementRow>
  /** What the cycle is and where it stands. */
  header: React.ReactNode
  /** The total and the validation, at the end of the header row. */
  figures: React.ReactNode
}) {
  const t = useTranslations('accounts.cardPage')
  // Read once: after a validation re-renders the page, the statement stays as
  // the person left it.
  const [initiallyOpen] = useState(open)
  const pages = usePages(first, movementsOf({ statementId }))
  const details = useRef<HTMLDetailsElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a statement already open when the page comes alive announces no toggle
  useEffect(() => {
    if (details.current?.open) pages.readAll()
  }, [])
  return (
    <details
      ref={details}
      // Anchor, so a total elsewhere leads straight to its statement.
      id={`statement-${statementId}`}
      open={initiallyOpen}
      onToggle={(event) => event.currentTarget.open && pages.readAll()}
      className="fold group/statement scroll-mt-28"
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a summary is the
          handle of its details, keyboard included; the rule does not know it. */}
      <summary
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('[data-keeps-fold]')) event.preventDefault()
        }}
        className="flex cursor-pointer list-none items-center gap-3 py-3 [&::-webkit-details-marker]:hidden"
      >
        <ChevronRightIcon className="size-3 shrink-0 text-faint transition-transform group-open/statement:rotate-90" />
        <div className="flex min-w-0 flex-col gap-0.5">{header}</div>
        <div data-keeps-fold className="ml-auto flex shrink-0 items-center gap-3">
          {figures}
        </div>
      </summary>
      <div className="relative flex flex-col divide-y divide-border/70 pb-4 pl-3.5">
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 bottom-4 left-[5px] w-px rounded-full bg-input"
        />
        {byPurchaseDay(pages.rows).map((m) => (
          <PurchaseRow key={m.id} movement={m} />
        ))}
        {pages.more && (pages.rows.length === 0 || pages.status === 'failed') && (
          <div className="flex flex-col gap-2 py-2.5">
            <ShowMore
              pages={pages}
              label={t('showPurchases')}
              pendingLabel={t('loadingPurchases')}
              failedLabel={t('purchasesFailed')}
            />
          </div>
        )}
      </div>
    </details>
  )
}
