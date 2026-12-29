'use client'

import { CheckIcon, ChevronDownIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useId, useState, useTransition } from 'react'
import { fold } from '@/components/master-detail'
import { PreferenceRefusal, PreferenceRow } from '@/components/preference-row'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { setTimeZonePreferenceAction } from '@/lib/actions'
import type { Refused } from '@/lib/actions/shared'
import { useFormat } from '@/lib/format'
import { currentName, namesOf } from '@/lib/time-zone-names'
import { cn } from '@/lib/utils'

/** A time zone is named with underscores and read, or typed, with spaces: "America/New_York". */
const spaced = (timeZone: string) => timeZone.replaceAll('_', ' ')
const underscored = (typed: string) => typed.trim().replaceAll(' ', '_')

/**
 * The time zone the person's current day is read in. Sent on the choice,
 * without a form, like the other preferences beside it. The example dates a
 * purchase made now, which is what the choice changes.
 */
export function TimeZonePreference({ value, today }: { value: string; today: string }) {
  const t = useTranslations('settings.timeZone')
  const format = useFormat()
  const [open, setOpen] = useState(false)

  return (
    <PreferenceRow
      label={t('label')}
      example={
        <p>
          {t.rich('example', {
            day: format.dateLong(today),
            strong: (chunks) => <span className="font-medium text-foreground">{chunks}</span>,
          })}
        </p>
      }
      control={
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              aria-label={t('current', { timeZone: spaced(currentName(value)) })}
              className="min-w-44 justify-between px-3 font-normal"
            >
              {spaced(currentName(value))}
              <ChevronDownIcon className="opacity-50" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" collisionPadding={16} className="w-72 p-2">
            <TimeZoneSearch value={value} onSettled={() => setOpen(false)} />
          </PopoverContent>
        </Popover>
      }
    />
  )
}

/**
 * Every time zone the browser knows, searched by name, the browser's own on
 * top: it is nearly always the one wanted. A place that changed name is listed
 * under the current one, whichever the browser gives, and found by both. A
 * browser does not list every name there is, so a name nothing matches can be
 * sent as typed. The server says whether it is a time zone, and what it refuses
 * stays in the field.
 */
function TimeZoneSearch({ value, onSettled }: { value: string; onSettled: () => void }) {
  const t = useTranslations('settings.timeZone')
  const listId = useId()
  const [pending, startTransition] = useTransition()
  const [refused, setRefused] = useState<Refused | null>(null)
  const [text, setText] = useState('')
  // The line the arrows or the pointer designated; null until they do.
  const [pointed, setPointed] = useState<string | null>(null)

  const [{ own, others }] = useState(() => {
    const own = currentName(new Intl.DateTimeFormat().resolvedOptions().timeZone)
    // UTC is one, and some browsers leave it out of their list.
    const all = new Set(['UTC', ...Intl.supportedValuesOf('timeZone').map(currentName).sort()])
    return { own, others: [...all].filter((timeZone) => timeZone !== own) }
  })
  const term = fold(spaced(text)).trim()
  const matching = (timeZones: string[]) =>
    timeZones.filter((timeZone) => namesOf(timeZone).some((name) => fold(spaced(name)).includes(term)))
  const groups = [
    { heading: t('browser'), timeZones: matching([own]) },
    { heading: t('all'), timeZones: matching(others) },
  ].filter(({ timeZones }) => timeZones.length > 0)
  const typed = underscored(text)
  const lines = groups.length > 0 ? groups.flatMap(({ timeZones }) => timeZones) : [typed]
  // Once something is typed, Enter takes the first line; before, nothing was
  // asked for, and Enter sends the empty field as it is.
  const designated = pointed ?? (term ? lines[0]! : null)
  const idOf = (line: string) => `${listId}-${lines.indexOf(line)}`

  const send = (timeZone: string) => {
    if (pending) return
    startTransition(async () => {
      const answer = await setTimeZonePreferenceAction(timeZone)
      // In a transition again, so the list closes on the new value and not before it.
      startTransition(() => {
        setRefused(answer)
        if (!answer) onSettled()
      })
    })
  }

  const point = (by: 1 | -1) => {
    const line = lines[(designated === null ? -1 : lines.indexOf(designated)) + by]
    if (line === undefined) return
    setPointed(line)
    document.getElementById(idOf(line))?.scrollIntoView({ block: 'nearest' })
  }

  const line = (timeZone: string, words: string) => (
    <div
      key={timeZone}
      id={idOf(timeZone)}
      role="option"
      tabIndex={-1}
      aria-selected={timeZone === designated}
      // mousedown, not click: the focus stays in the field, where a refusal is corrected.
      onMouseDown={(e) => {
        e.preventDefault()
        send(timeZone)
      }}
      onPointerMove={() => setPointed(timeZone)}
      className={cn(
        'flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-[12.5px]',
        timeZone === designated && 'bg-accent',
      )}
    >
      <span className="truncate">{words}</span>
      {timeZone === currentName(value) && <CheckIcon className="ml-auto size-3.5 shrink-0" />}
    </div>
  )

  return (
    <>
      <Input
        value={text}
        placeholder={t('search')}
        autoComplete="off"
        role="combobox"
        aria-label={t('label')}
        aria-expanded
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={designated === null ? undefined : idOf(designated)}
        aria-invalid={refused !== null}
        onChange={(e) => {
          setText(e.target.value)
          setPointed(null)
          setRefused(null)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            point(e.key === 'ArrowDown' ? 1 : -1)
          } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send(designated ?? typed)
          }
        }}
      />
      {refused && (
        <p className="px-1 pt-2 text-[11px]">
          <PreferenceRefusal refused={refused} />
        </p>
      )}
      <div
        id={listId}
        role="listbox"
        aria-label={t('label')}
        aria-busy={pending}
        className={cn('mt-1 max-h-56 overflow-y-auto', pending && 'opacity-50')}
      >
        {groups.map(({ heading, timeZones }) => (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset is not allowed in a listbox.
          <div key={heading} role="group" aria-label={heading} className="py-1">
            <div aria-hidden className="px-1 py-1.5 text-[11px] text-faint">
              {heading}
            </div>
            {timeZones.map((timeZone) => line(timeZone, spaced(timeZone)))}
          </div>
        ))}
        {groups.length === 0 && line(typed, t('use', { name: text.trim() }))}
      </div>
    </>
  )
}
