'use client'

import type { PeriodUnit } from '@abacus/application/vocabulary'
import { CalendarIcon, ChevronRightIcon, CoinsIcon, SkipForwardIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useState } from 'react'
import { AmountInput } from '@/components/amount-input'
import { FoldSection } from '@/components/fold-section'
import { DateField } from '@/components/forms'
import { Rows } from '@/components/page-shell'
import { RowMenu } from '@/components/row-menu'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { confirmOccurrenceAction, skipOccurrenceAction } from '@/lib/actions/commitments'
import { useFormat } from '@/lib/format'

export interface PendingItem {
  commitmentId: string
  label: string
  dueOn: string
  /** Financing only: tells its lines due the same day apart. */
  installmentId: string | null
  /**
   * The rhythm decides what the occurrence is named after: a monthly or yearly
   * one is about its month, which is what it reads as; a weekly one has no
   * month and keeps its date alone.
   */
  periodUnit: PeriodUnit
  /** Not at its date yet: listed so an early debit or salary has somewhere to go. */
  ahead: boolean
  /** In the commitment's currency, like the field that confirms it. */
  amount: number
  currency: string
  incoming: boolean
  /**
   * The account of its own date, which is not always the one the commitment
   * hits today: an occurrence left pending across a move keeps the old one.
   */
  account: string
  /**
   * Investment plan only: where the money goes and what it buys. Its presence
   * is what turns the confirmation into a two-write gesture, and what makes the
   * quantity required.
   */
  placement?: { targetAccount: string; asset: string }
}

/**
 * Expected occurrences awaiting a decision. Confirming is not a yes/no: the
 * amount is editable in place because reality diverges routinely: a salary
 * moves with the number of working days, a bonus lands, a subscription creeps
 * up. Recording the truth always wins over the expectation.
 *
 * Once the entered amount differs, one question appears, is this the new
 * normal? Because that is the only thing the app cannot infer, and the
 * answer decides between a one-off month and a historised price change.
 *
 * A scheduled placement asks for one thing more, and it is not optional: the
 * quantity bought. The order executed at a price no daily close reproduces, so
 * nothing here can work it out. What the broker did not invest is the rarer
 * case, so it lives behind the row's menu rather than in the way.
 *
 * Occurrences settle in order, the oldest one of a commitment first, so only
 * that row carries the gesture and a later one says what it waits for. The
 * gesture names the occurrence its row shows: settled meanwhile, it is refused
 * rather than the following one settled in its place. The ones still ahead of
 * today are folded away: they are not work to do but a possibility, for the
 * debit or the salary that lands before its month.
 */
export function PendingOccurrences({
  items,
  back,
  today,
  aheadInPanel,
}: {
  /** Oldest first, as the service lists them. */
  items: PendingItem[]
  /** Where a failed action comes back to, with its message. */
  back: string
  today: string
  /**
   * The ones still ahead open in a side panel rather than unfold in place:
   * inside a card set beside the page's figure, unfolding them would push the
   * whole page down for what is only a possibility.
   */
  aheadInPanel?: boolean
}) {
  const t = useTranslations('recurring.pending')
  const oldest = new Map<string, PendingItem>()
  for (const item of items) if (!oldest.has(item.commitmentId)) oldest.set(item.commitmentId, item)
  const row = (item: PendingItem) => {
    const first = oldest.get(item.commitmentId)!
    return (
      <PendingRow
        // With its day and its amount: a line revised meanwhile starts over from
        // the revision, one left as it was keeps what was typed in it.
        key={`${item.commitmentId}-${item.installmentId}-${item.dueOn}-${item.amount}`}
        item={item}
        back={back}
        today={today}
        after={first === item ? null : first.dueOn}
      />
    )
  }
  const due = items.filter((item) => !item.ahead)
  const ahead = items.filter((item) => item.ahead)
  return (
    <>
      {due.length > 0 && <Rows>{due.map(row)}</Rows>}
      {ahead.length > 0 && aheadInPanel && (
        <Sheet>
          <SheetTrigger asChild>
            <button
              type="button"
              className="flex items-center gap-1.5 self-start py-2.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:text-foreground data-[state=open]:text-primary"
            >
              {t('ahead')}
              <span className="text-faint tabular">{ahead.length}</span>
              <ChevronRightIcon className="size-3.5 text-faint" />
            </button>
          </SheetTrigger>
          {/* Wide enough for an amount, the date that opens ahead, Confirmer and
              the menu on one line. */}
          <SheetContent className="w-full gap-0 overflow-y-auto sm:max-w-lg">
            <SheetHeader className="border-b border-border">
              <SheetTitle className="text-[15px]">{t('ahead')}</SheetTitle>
              <SheetDescription className="text-[12px]">{t('aheadDescription')}</SheetDescription>
            </SheetHeader>
            <div className="px-4">
              <Rows className="border-t-0">{ahead.map(row)}</Rows>
            </div>
          </SheetContent>
        </Sheet>
      )}
      {ahead.length > 0 && !aheadInPanel && (
        <FoldSection title={t('ahead')} description={t('aheadFoldDescription')}>
          <Rows>{ahead.map(row)}</Rows>
        </FoldSection>
      )}
    </>
  )
}

/** Which occurrence a gesture is about: the one its row shows. */
function ShownOccurrence({ item }: { item: PendingItem }) {
  return (
    <>
      <input type="hidden" name="commitmentId" value={item.commitmentId} />
      <input type="hidden" name="dueOn" value={item.dueOn} />
      <input type="hidden" name="installmentId" value={item.installmentId ?? ''} />
    </>
  )
}

function PendingRow({
  item,
  back,
  today,
  after,
}: {
  item: PendingItem
  back: string
  today: string
  /** The older occurrence of the same commitment this one waits for, if any. */
  after: string | null
}) {
  const t = useTranslations('recurring.pending')
  const format = useFormat()
  const expected = item.amount.toFixed(2)
  const [amount, setAmount] = useState(expected)
  // Confirmed ahead of its date, an occurrence is almost never at that date:
  // the field opens so the expected day is not written by default.
  const [dateOpen, setDateOpen] = useState(item.ahead)
  const [partial, setPartial] = useState(false)
  const [quantity, setQuantity] = useState('')
  const placement = item.placement
  const foreign = item.currency !== 'EUR'
  const inCurrency = (value: number) => (foreign ? format.money(value, item.currency) : format.eur(value, 2))

  const entered = Number(amount)
  const differs = amount !== '' && Number.isFinite(entered) && entered !== item.amount
  const gap = entered - item.amount

  return (
    <div className="flex flex-col gap-2 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        {/* The words wrap before the form drops under them: the gesture stays
            on the line of the name it confirms. */}
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-[13px] font-medium">{item.label}</p>
          <p className="text-[11px] text-faint">
            {[
              item.periodUnit !== 'week' && format.monthLong(item.dueOn),
              t('expectedOn', { date: format.date(item.dueOn) }),
              placement
                ? t('placement', {
                    amount: inCurrency(item.amount),
                    from: item.account,
                    to: placement.targetAccount,
                    asset: placement.asset,
                  })
                : // The amount is in the field beside it, ready to be corrected; a
                  // row waiting on an older one has no field, so it says it here.
                  after
                  ? t(item.incoming ? 'creditOfOn' : 'debitOfOn', {
                      amount: inCurrency(item.amount),
                      account: item.account,
                    })
                  : t(item.incoming ? 'creditOn' : 'debitOn', { account: item.account }),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>

        {after && (
          <p className="ml-auto text-[11.5px] text-faint">{t('after', { date: format.date(after) })}</p>
        )}

        {after === null && (
          // The menu stays beside the form, which wraps on its own: left to
          // the row, it would fall alone onto a line once the date opens.
          <div className="ml-auto flex items-center gap-2">
            <form action={confirmOccurrenceAction} className="flex flex-wrap items-center justify-end gap-2">
              <ShownOccurrence item={item} />
              <input type="hidden" name="back" value={back} />
              <AmountInput
                name="amount"
                defaultValue={expected}
                onValueChange={setAmount}
                className="h-7 w-28 text-[12.5px]"
                aria-label={t(placement ? 'actualPaid' : item.incoming ? 'actualReceived' : 'actualDebited', {
                  foreign: String(foreign),
                  currency: item.currency,
                })}
              />
              {foreign && (
                <AmountInput
                  name="eurAmount"
                  placeholder={t('eurPlaceholder')}
                  className="h-7 w-36 text-[12.5px]"
                  aria-label={item.incoming ? t('eurCredited') : t('eurDebited')}
                />
              )}
              {/* Required, and typed as the broker states it: fractions are the
              norm on a fixed-sum order. */}
              {placement && (
                <Input
                  name="quantity"
                  inputMode="decimal"
                  placeholder={t('quantityPlaceholder')}
                  autoComplete="off"
                  value={quantity}
                  onChange={(e) => setQuantity(e.target.value)}
                  className="h-7 w-32 text-[12.5px]"
                  aria-label={t('quantityLabel')}
                />
              )}
              {placement && partial && (
                <AmountInput
                  name="investedAmount"
                  placeholder={t('investedPlaceholder')}
                  className="h-7 w-32 text-[12.5px]"
                  aria-label={t('investedLabel')}
                />
              )}
              {dateOpen && (
                <div className="w-40">
                  <DateField name="date" today={today} defaultValue={item.dueOn} />
                </div>
              )}
              <Button size="sm" type="submit" className="h-7" disabled={placement !== undefined && !quantity}>
                {t('confirm')}
              </Button>

              {/* The one thing the app cannot guess, asked only when it applies. */}
              {differs && (
                <Label className="flex w-full items-center gap-2 text-[11.5px] font-normal text-muted-foreground">
                  <Checkbox name="newAmount" />
                  <span>
                    {t.rich('newUsual', {
                      gap: `${gap > 0 ? '+' : '−'}${inCurrency(Math.abs(gap))}`,
                      tone: (chunks) => (
                        <span className={gap > 0 === item.incoming ? 'text-good' : 'text-destructive'}>
                          {chunks}
                        </span>
                      ),
                    })}
                  </span>
                </Label>
              )}
            </form>

            <RowMenu label={item.label}>
              <DropdownMenuItem onSelect={() => setDateOpen((v) => !v)}>
                <CalendarIcon />
                {dateOpen ? t('keepDate') : placement ? t('paidOtherDate') : t('receivedOtherDate')}
              </DropdownMenuItem>
              {/* A broker that buys no fraction leaves the remainder in cash, which
              is where it really is: the rarer case, so it is asked for. */}
              {placement && (
                <DropdownMenuItem onSelect={() => setPartial((v) => !v)}>
                  <CoinsIcon />
                  {partial ? t('allInvested') : t('partlyCash')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem asChild variant="destructive">
                <form action={skipOccurrenceAction}>
                  <ShownOccurrence item={item} />
                  <input type="hidden" name="back" value={back} />
                  <button type="submit" className="flex w-full items-center gap-2">
                    <SkipForwardIcon />
                    {t('skip')}
                  </button>
                </form>
              </DropdownMenuItem>
            </RowMenu>
          </div>
        )}
      </div>
    </div>
  )
}
