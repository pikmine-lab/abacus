'use client'

import { PencilIcon, ScaleIcon, Trash2Icon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useActionState, useEffect, useState } from 'react'
import { AmountInput } from '@/components/amount-input'
import { ActionForm, DateField, Field, FormSelect, SubmitButton, TextField } from '@/components/forms'
import { RowMenu } from '@/components/row-menu'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { Label } from '@/components/ui/label'
import {
  correctBalanceCheckAction,
  deleteBalanceCheckAction,
  settleCheckGapAction,
} from '@/lib/actions/movements'
import { useFormat } from '@/lib/format'

export interface CheckEntry {
  id: string
  checkedOn: string
  declared: number
  computed: number
  gap: number
  /** Whether an adjustment movement settled the gap. */
  settled: boolean
  /** What the person wrote when pointing it. */
  note: string | null
}

/** Checks of one account, most recent first, and where the older ones start; null when there are none. */
export interface CheckPage {
  checks: CheckEntry[]
  next: string | null
}

/** What the settling form offers to attribute and file the adjustment. */
export interface SettleOptions {
  actors: { id: string; name: string }[]
  categories: { id: string; name: string }[]
}

/** Reads that many pages of the history of an account, the first starting at `after`. */
async function readPages(accountId: string, after: string, pages: number, signal: AbortSignal) {
  const read: CheckPage = { checks: [], next: after }
  for (let page = 0; page < pages && read.next; page++) {
    const query = new URLSearchParams({ account: accountId, after: read.next })
    const response = await fetch(`/api/balance-checks?${query}`, { signal })
    if (!response.ok) throw new Error(`balance checks: ${response.status}`)
    const { checks, next }: CheckPage = await response.json()
    read.checks.push(...checks)
    read.next = next
  }
  return read
}

/**
 * The checks older than those the page came with, read when they are asked
 * for. A gesture on any check gives the page a new first part: what was read
 * after it is then read again, so that a corrected check never shows its
 * former figures.
 */
function useOlderChecks(accountId: string, recent: CheckPage) {
  const [asked, setAsked] = useState({ pages: 0 })
  const [older, setOlder] = useState<CheckPage & { pages: number }>({ checks: [], next: null, pages: 0 })
  const [status, setStatus] = useState<'idle' | 'reading' | 'failed'>('idle')

  useEffect(() => {
    const { pages } = asked
    if (pages === 0 || !recent.next) return
    const controller = new AbortController()
    setStatus('reading')
    readPages(accountId, recent.next, pages, controller.signal)
      .then((read) => {
        if (controller.signal.aborted) return
        setOlder({ ...read, pages })
        setStatus('idle')
      })
      // Aborted, the newer reading owns the state.
      .catch(() => controller.signal.aborted || setStatus('failed'))
    return () => controller.abort()
  }, [accountId, recent, asked])

  const read = recent.next !== null && older.pages > 0
  // Until they are read again, the older ones may hold a check that moved up.
  const shown = new Set(recent.checks.map(({ id }) => id))
  return {
    checks: read ? [...recent.checks, ...older.checks.filter(({ id }) => !shown.has(id))] : recent.checks,
    more: (read ? older.next : recent.next) !== null,
    status,
    /** One page further than what is read, which tries again after a failure. */
    readMore: () => setAsked({ pages: older.pages + 1 }),
  }
}

/**
 * What was pointed on an account, and how to repair it. A check is a claim
 * about reality ("the balance was this, that day"), so it is mistypable like
 * any other declaration: the amount, and the day it was read. The history
 * opens on the most recent ones, and says when there are older ones to show.
 */
export function BalanceCheckHistory({
  accountId,
  checks: recent,
  options,
  today,
}: {
  accountId: string
  checks: CheckPage
  options: SettleOptions
  today: string
}) {
  const t = useTranslations('accounts.history')
  const { checks, more, status, readMore } = useOlderChecks(accountId, recent)
  if (checks.length === 0) return <p className="text-[13px] text-faint">{t('never')}</p>

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col divide-y divide-border/70 border-y border-border">
        {checks.map((check) => (
          <CheckRow key={check.id} check={check} options={options} today={today} />
        ))}
      </div>
      {status === 'failed' && <p className="text-[12.5px] text-destructive">{t('moreFailed')}</p>}
      {more && (
        <Button
          variant="link"
          className="h-auto self-start p-0 text-[12.5px] font-normal text-muted-foreground underline-offset-2 hover:text-primary"
          // Not disabled while it reads: it would lose the focus of whoever pressed it.
          aria-disabled={status === 'reading'}
          onClick={() => status !== 'reading' && readMore()}
        >
          {status === 'reading' ? t('loadingMore') : t('more')}
        </Button>
      )}
    </div>
  )
}

function CheckRow({ check, options, today }: { check: CheckEntry; options: SettleOptions; today: string }) {
  const t = useTranslations('accounts')
  const format = useFormat()
  const day = format.date(check.checkedOn)
  const [correcting, setCorrecting] = useState(false)
  const [settling, setSettling] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteState, remove, deletePending] = useActionState(deleteBalanceCheckAction, {})

  useEffect(() => {
    if (deleteState.ok) setDeleting(false)
  }, [deleteState.ok])

  return (
    <div className="flex items-center gap-3 py-2.5">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[12.5px]">{day}</span>
        <span className={`text-[11px] ${check.gap === 0 ? 'text-faint' : 'text-destructive'}`}>
          {check.gap === 0 ? t('history.noGap') : t('history.gapOf', { amount: format.eur(check.gap, 2) })}
          {check.settled && ` · ${t('history.settledByAdjustment')}`}
        </span>
        {check.note && (
          <span role="note" className="truncate text-[11px] text-muted-foreground">
            {t('history.note', { note: check.note })}
          </span>
        )}
      </div>
      <div className="ml-auto flex shrink-0 flex-col items-end gap-0.5">
        <span className="font-mono text-[12.5px] tabular">{format.eur(check.declared, 2)}</span>
        <span className="font-mono text-[11px] text-faint tabular">
          {t('history.computed', { amount: format.eur(check.computed, 2) })}
        </span>
      </div>
      <RowMenu label={t('history.rowLabel', { date: day })}>
        <DropdownMenuItem onSelect={() => setCorrecting(true)}>
          <PencilIcon />
          {t('actions.correct')}
        </DropdownMenuItem>
        {check.gap !== 0 && !check.settled && (
          <DropdownMenuItem onSelect={() => setSettling(true)}>
            <ScaleIcon />
            {t('settle.title')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
          <Trash2Icon />
          {t('actions.delete')}
        </DropdownMenuItem>
      </RowMenu>

      <Dialog open={correcting} onOpenChange={setCorrecting}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-[15px]">{t('history.correctTitle', { date: day })}</DialogTitle>
            <DialogDescription className="text-[12px]">
              {t('history.correctDescription')}
              {check.settled && ` ${t('history.correctSettled')}`}
            </DialogDescription>
          </DialogHeader>
          <ActionForm action={correctBalanceCheckAction} onSuccess={() => setCorrecting(false)}>
            <input type="hidden" name="checkId" value={check.id} />
            <Field label={t('fields.realBalance')} name="balance">
              <AmountInput name="balance" defaultValue={check.declared.toFixed(2)} />
            </Field>
            <Field label={t('history.readOn')} name="checkedOn">
              <DateField name="checkedOn" today={today} defaultValue={check.checkedOn} />
            </Field>
            <TextField
              name="note"
              label={t('fields.note')}
              defaultValue={check.note ?? ''}
              autoComplete="off"
            />
            <SubmitButton className="self-start">{t('actions.save')}</SubmitButton>
          </ActionForm>
        </DialogContent>
      </Dialog>

      <Dialog open={settling} onOpenChange={setSettling}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-[15px]">{t('settle.title')}</DialogTitle>
            <DialogDescription className="text-[12px]">
              {t(check.gap < 0 ? 'settle.missingOut' : 'settle.missingIn', {
                amount: format.eur(Math.abs(check.gap), 2),
                date: day,
              })}{' '}
              {t('settle.explain')}
            </DialogDescription>
          </DialogHeader>
          <ActionForm
            action={settleCheckGapAction}
            onSuccess={() => setSettling(false)}
            successLabel={t('settle.success')}
          >
            <input type="hidden" name="checkId" value={check.id} />
            <datalist id={`settle-actors-${check.id}`}>
              {options.actors.map((a) => (
                <option key={a.id} value={a.name} />
              ))}
            </datalist>
            <TextField
              name="actor"
              label={t('settle.attributedTo')}
              list={`settle-actors-${check.id}`}
              placeholder={t('settle.unknown')}
              autoComplete="off"
            />
            <Field label={t('settle.category')}>
              <FormSelect
                name="categoryId"
                noneLabel={t('settle.noCategory')}
                options={options.categories.map((c) => ({ value: c.id, label: c.name }))}
              />
            </Field>
            <TextField name="note" label={t('settle.note')} defaultValue={t('settle.noteDefault')} />
            {/* The question the app cannot answer for the user: an écart that
                stands for forgotten entries belongs in the analysis, one that
                explains nothing does not. Unchecked by default, because the
                first case is the ordinary one. */}
            <Label className="flex items-start gap-2 text-[11.5px] font-normal text-muted-foreground">
              <Checkbox name="ghost" className="mt-px" />
              <span>{t('settle.ghost')}</span>
            </Label>
            <SubmitButton className="self-start">{t('settle.submit')}</SubmitButton>
          </ActionForm>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('history.deleteTitle', { date: day })}</AlertDialogTitle>
            <AlertDialogDescription>
              {check.settled ? t('history.deleteSettled') : t('history.deleteUnsettled')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteState.error && <p className="text-xs text-destructive">{deleteState.error}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel>{t('actions.cancel')}</AlertDialogCancel>
            <form action={remove}>
              <input type="hidden" name="checkId" value={check.id} />
              <Button type="submit" variant="destructive" disabled={deletePending}>
                {deletePending ? '…' : t('actions.delete')}
              </Button>
            </form>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
