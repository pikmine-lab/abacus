'use client'

import { ArrowRightIcon, CalendarIcon, ChevronLeftIcon, ChevronRightIcon } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { createContext, useActionState, useContext, useEffect, useRef, useState } from 'react'
import { useFormStatus } from 'react-dom'
import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { CALENDAR_LOCALE } from '@/i18n/calendar'
import type { FormState } from '@/lib/actions/shared'
import { useFormat } from '@/lib/format'
import { cn } from '@/lib/utils'

/**
 * Per-field messages from the last submit. A context rather than props because
 * fields sit several levels below the form, and threading an error through
 * every intermediate component is how a field ends up showing someone else's
 * message.
 */
export const FieldErrors = createContext<Record<string, string> | undefined>(undefined)

export function Field({
  label,
  name,
  children,
  className,
}: {
  label: string
  /** Input name this label belongs to; enables its error message and styling. */
  name?: string
  children: React.ReactNode
  className?: string
}) {
  const errors = useContext(FieldErrors)
  const error = name ? errors?.[name] : undefined
  return (
    <Label
      data-invalid={error ? '' : undefined}
      className={cn(
        'flex min-w-0 flex-col items-stretch gap-1.5 text-xs font-normal text-muted-foreground',
        // Reaches the control inside, whatever it is: an input, a Select
        // trigger or the date button are all rendered by children.
        'data-invalid:text-destructive data-invalid:[&_button]:border-destructive data-invalid:[&_input]:border-destructive',
        className,
      )}
    >
      {label}
      {children}
      {error && <span className="text-[11px] text-destructive">{error}</span>}
    </Label>
  )
}

/**
 * A text field that survives a rejected submit. React resets uncontrolled
 * inputs once a form action settles, which is right after a success and wrong
 * after a validation error, where retyping everything is the punishment for one
 * missing select. Holding the value in state keeps it; the form's key still
 * clears it on success by remounting.
 */
export function TextField({
  name,
  label,
  defaultValue = '',
  onValueChange,
  ...props
}: Omit<React.ComponentProps<typeof Input>, 'name' | 'value' | 'defaultValue'> & {
  name: string
  label: string
  defaultValue?: string
  /** For callers deriving something from what is typed, such as a proposal. */
  onValueChange?: (value: string) => void
}) {
  const [value, setValue] = useState(defaultValue)
  return (
    <Field label={label} name={name}>
      <Input
        name={name}
        value={value}
        onChange={(e) => {
          setValue(e.target.value)
          onValueChange?.(e.target.value)
        }}
        {...props}
      />
    </Field>
  )
}

/* Radix items cannot carry an empty value, so the optional "none" item uses a
   sentinel mapped back to '' (which the server actions read as absent). */
const NONE = '__none__'

export function FormSelect({
  name,
  options,
  placeholder,
  required,
  noneLabel,
  defaultValue = '',
  ariaLabel,
  onValueChange,
  groups = [],
}: {
  name: string
  options: { value: string; label: string }[]
  /** Options under a heading of their own, after the plain ones. */
  groups?: { label: string; options: { value: string; label: string }[] }[]
  placeholder?: string
  required?: boolean
  /** Visible item that clears the selection, for optional fields. */
  noneLabel?: string
  defaultValue?: string
  /** For a select standing in a row rather than under a `Field` label. */
  ariaLabel?: string
  /** For callers deriving something from the choice, such as a preview. */
  onValueChange?: (value: string) => void
}) {
  const [value, setValue] = useState(defaultValue)
  return (
    <Select
      name={name}
      required={required}
      value={value}
      onValueChange={(v) => {
        const next = v === NONE ? '' : v
        setValue(next)
        onValueChange?.(next)
      }}
    >
      <SelectTrigger className="w-full" aria-label={ariaLabel}>
        <SelectValue placeholder={placeholder ?? noneLabel} />
      </SelectTrigger>
      <SelectContent>
        {noneLabel && <SelectItem value={NONE}>{noneLabel}</SelectItem>}
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
        {groups.map((group) => (
          <SelectGroup key={group.label}>
            <SelectLabel>{group.label}</SelectLabel>
            {group.options.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  )
}

/* Local dates only (YYYY-MM-DD), never through Date.toISOString (timezone shift). */
function toIsoDay(date: Date): string {
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${m}-${d}`
}

function fromIsoDay(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y!, m! - 1, d!)
}

export function DateField({
  name,
  today,
  defaultValue,
  onValueChange,
}: {
  name: string
  /** The current day of the person, "YYYY-MM-DD": the calendar marks it, and an empty field opens on it. */
  today: string
  defaultValue?: string
  /** Receives the day as "YYYY-MM-DD", for callers that derive from it. */
  onValueChange?: (day: string) => void
}) {
  const t = useTranslations('common.fields')
  const format = useFormat()
  const language = useLocale()
  const [date, setDate] = useState<Date | undefined>(defaultValue ? fromIsoDay(defaultValue) : undefined)
  const [open, setOpen] = useState(false)
  return (
    <>
      <input type="hidden" name={name} value={date ? toIsoDay(date) : ''} />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="outline" className="w-full justify-between font-normal">
            {date ? (
              format.dateLong(toIsoDay(date))
            ) : (
              <span className="text-muted-foreground">{t('pickDate')}</span>
            )}
            <CalendarIcon className="text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar
            mode="single"
            locale={CALENDAR_LOCALE[language]}
            today={fromIsoDay(today)}
            selected={date}
            defaultMonth={date}
            onSelect={(d) => {
              setDate(d)
              if (d) onValueChange?.(toIsoDay(d))
              setOpen(false)
            }}
          />
        </PopoverContent>
      </Popover>
    </>
  )
}

/**
 * A month, picked out of a year laid flat. Same shape as `DateField` because
 * it is the same thing one notch coarser: a trigger showing the value, and a
 * calendar under it.
 *
 * A grid rather than a list of months: a dropdown holding a value the reader
 * already knows makes them hunt for it, which is the case NN/g names against
 * dropdowns, and a year of them overflows the under-ten options a date
 * dropdown is worth. Twelve buttons show the whole year at once, which is the
 * range this field is ever used over, so any month is one click and any other
 * year two. `react-day-picker` stops at day granularity (its modes are single,
 * multiple and range), hence the grid composed here from Popover and Button.
 *
 * `anchor` is the day the month is stated against: its own month is marked,
 * and choosing it means "no month of its own" rather than writing a default.
 * Without one, the field holds a month of its own and nothing else, such as
 * the expiry printed on a card, and opens on the year of `today`.
 */
export function MonthField({
  name,
  today,
  anchor,
  value,
  onValueChange,
}: {
  name: string
  /** The current day of the person, "YYYY-MM-DD". */
  today: string
  /** The movement's day, "YYYY-MM-DD". */
  anchor?: string
  /** "YYYY-MM", or null when the month follows the day above (or is not chosen yet). */
  value: string | null
  onValueChange: (month: string | null) => void
}) {
  const t = useTranslations('common.fields')
  const format = useFormat()
  // From the locale rather than kept as a hardcoded list per language.
  const monthLabels = Array.from({ length: 12 }, (_, i) =>
    format.dateAs(`2000-${String(i + 1).padStart(2, '0')}-01`, { month: 'short' }),
  )
  const own = anchor?.slice(0, 7)
  const shown = value ?? own ?? today.slice(0, 7)
  const [open, setOpen] = useState(false)
  const [year, setYear] = useState(Number(shown.slice(0, 4)))
  const pick = (month: string | null) => {
    onValueChange(month === own ? null : month)
    setOpen(false)
  }
  return (
    <>
      <input type="hidden" name={name} value={value ?? ''} />
      <Popover
        open={open}
        // Reopening lands on the year of the current value: the date may have
        // moved since it was last opened.
        onOpenChange={(next) => {
          if (next) setYear(Number(shown.slice(0, 4)))
          setOpen(next)
        }}
      >
        <PopoverTrigger asChild>
          <Button variant="outline" className="w-full justify-between font-normal">
            {value ? (
              <span className={cn(own && 'text-primary')}>{format.monthLong(value)}</span>
            ) : own ? (
              <span className="text-muted-foreground">
                {t('monthOfDateNamed', { month: format.monthLong(own) })}
              </span>
            ) : (
              <span className="text-muted-foreground">{t('pickMonth')}</span>
            )}
            <CalendarIcon className="text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-3" align="start">
          <div className="flex items-center justify-between pb-2">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={t('previousYear')}
              onClick={() => setYear(year - 1)}
            >
              <ChevronLeftIcon className="size-4" />
            </Button>
            <span className="text-sm font-medium tabular">{year}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={t('nextYear')}
              onClick={() => setYear(year + 1)}
            >
              <ChevronRightIcon className="size-4" />
            </Button>
          </div>
          <div className="grid grid-cols-4 gap-1">
            {monthLabels.map((label, index) => {
              const month = `${year}-${String(index + 1).padStart(2, '0')}`
              const selected = month === value
              return (
                <Button
                  key={month}
                  type="button"
                  variant={selected ? 'default' : 'ghost'}
                  size="sm"
                  aria-pressed={selected}
                  // The movement's own month is marked the way the calendar
                  // marks today: it is the value the field already means.
                  className={cn(
                    'h-8 w-16 font-normal',
                    !selected && month === own && 'bg-accent text-accent-foreground',
                  )}
                  onClick={() => pick(month)}
                >
                  {label}
                </Button>
              )
            })}
          </div>
          {own && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mt-2 h-8 w-full font-normal text-muted-foreground"
              onClick={() => pick(null)}
            >
              {t('monthOfDate')}
            </Button>
          )}
        </PopoverContent>
      </Popover>
    </>
  )
}

/**
 * A day of the month, for what repeats every month on the same day (a card's
 * cut-off, its debit). The month laid flat, like `MonthField` lays a year:
 * the value is one click away and none has to be hunted in a list of 31. The
 * 31st is the month's end in every month, which is how banks state it, so the
 * cell says "fin".
 */
export function DayOfMonthField({
  name,
  defaultValue,
  onValueChange,
}: {
  name: string
  defaultValue?: number
  onValueChange?: (day: number) => void
}) {
  const t = useTranslations('common.fields')
  const [day, setDay] = useState<number | undefined>(defaultValue)
  const [open, setOpen] = useState(false)
  return (
    <>
      <input type="hidden" name={name} value={day ?? ''} />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="outline" className="w-full justify-between font-normal">
            {day ? (
              day === 31 ? (
                t('monthEnd')
              ) : (
                t('dayOfMonth', { day })
              )
            ) : (
              <span className="text-muted-foreground">{t('pickDay')}</span>
            )}
            <CalendarIcon className="text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-3" align="start">
          <div className="grid grid-cols-7 gap-1">
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
              <Button
                key={d}
                type="button"
                variant={d === day ? 'default' : 'ghost'}
                size="sm"
                aria-pressed={d === day}
                aria-label={d === 31 ? t('monthEnd') : t('dayOfMonth', { day: d })}
                className="size-8 p-0 font-normal tabular"
                onClick={() => {
                  setDay(d)
                  onValueChange?.(d)
                  setOpen(false)
                }}
              >
                {d === 31 ? t('monthEndShort') : d}
              </Button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </>
  )
}

export function SubmitButton({ children, ...props }: React.ComponentProps<typeof Button>) {
  const { pending } = useFormStatus()
  return (
    <Button type="submit" disabled={pending} {...props}>
      {pending ? '…' : children}
    </Button>
  )
}

/**
 * Wires a server action returning FormState to a form: shows the error in
 * place, resets the fields after a success.
 */
type CountedState = FormState & { n: number }

export function ActionForm({
  action,
  className,
  successLabel,
  onSuccessOpen,
  onSuccess,
  children,
}: {
  action: (prev: FormState, formData: FormData) => Promise<FormState>
  className?: string
  /** Acknowledgement kept in place, so entering several in a row stays fluid. */
  successLabel?: string
  /**
   * Makes the acknowledgement lead to what was just written: it then reads as
   * a path to its detail instead of only naming it.
   */
  onSuccessOpen?: (state: FormState) => void
  /**
   * Called once per success with what the action reported, for a panel that
   * should close itself, or act on a figure the action answered with.
   */
  onSuccess?: (state: FormState) => void
  children: React.ReactNode
}) {
  const [state, formAction] = useActionState(
    async (prev: CountedState, formData: FormData): Promise<CountedState> => {
      const result = await action(prev, formData)
      // The success counter keys the form: a success remounts it (clearing the
      // fields), an error leaves it in place so nothing typed is lost.
      return { ...result, n: result.ok ? prev.n + 1 : prev.n }
    },
    { n: 0 },
  )
  // Guarded by the last counter fired, so a re-render cannot call it twice
  // while still firing once per actual success.
  const fired = useRef(0)
  useEffect(() => {
    if (state.ok && state.n > fired.current) {
      fired.current = state.n
      onSuccess?.(state)
    }
  }, [state, onSuccess])
  return (
    // noValidate: validation is ours, so the browser never puts a bubble on a
    // field the user was not editing.
    <form noValidate action={formAction} key={state.n} className={cn('flex flex-col gap-3', className)}>
      <FieldErrors.Provider value={state.fields}>{children}</FieldErrors.Provider>
      {state.error && <p className="text-xs text-destructive">{state.error}</p>}
      {successLabel && state.ok && state.n > 0 && (
        <p aria-live="polite" className="text-xs text-good">
          {onSuccessOpen ? (
            <button
              type="button"
              onClick={() => onSuccessOpen(state)}
              className="inline-flex cursor-pointer items-center gap-1 underline-offset-2 hover:underline"
            >
              ✓ {successLabel}
              {state.n > 1 ? ` (${state.n})` : ''}
              <ArrowRightIcon className="size-3" />
            </button>
          ) : (
            <>
              ✓ {successLabel}
              {state.n > 1 ? ` (${state.n})` : ''}
            </>
          )}
        </p>
      )}
    </form>
  )
}
