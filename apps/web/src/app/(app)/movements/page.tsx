import {
  accounts as accountsOf,
  cards as cardsOf,
  categories as categoriesOf,
  listActors,
  movements as movementsOf,
  openClaims,
} from '@abacus/application'
import { ADVANCE_FILTERS, DEFAULT_MOVEMENT_SORT, MOVEMENT_SORTS } from '@abacus/application/vocabulary'
import type { MovementKind } from '@abacus/core/domain'
import { listActivities } from '@abacus/core/services/catalog'
import { outstandingInvoices } from '@abacus/core/services/invoices'
import { getTranslations } from 'next-intl/server'
import { ActionCard } from '@/components/composition'
import { EntryDock } from '@/components/entry-dock'
import { EntrySheet } from '@/components/entry-sheet'
import { MovementFilters } from '@/components/movement-filters'
import { MovementForm } from '@/components/movement-form'
import { MovementPanel } from '@/components/movement-panel'
import { MovementList } from '@/components/movement-rows'
import { OutstandingAdvances } from '@/components/outstanding-advances'
import { PageBody } from '@/components/page-shell'
import { PeriodHeader } from '@/components/period-header'
import { RefusedGesture } from '@/components/refused-gesture'
import { linkChoices } from '@/lib/advance-data'
import { getFormat } from '@/lib/format-server'
import { movementFormOptions } from '@/lib/movement-form-data'
import { type MovementSelection, movementRows } from '@/lib/movement-rows'
import { resolvePeriod } from '@/lib/period'
import { currentReading } from '@/lib/reading'
import { requestContext } from '@/lib/request-context'
import { sorter } from '@/lib/sort'
import { idParam, NONE } from '@/lib/utils'

export const dynamic = 'force-dynamic'

export async function generateMetadata() {
  const t = await getTranslations('movements')
  return { title: t('title') }
}

const PATH = '/movements'
const KINDS: MovementKind[] = ['expense', 'income', 'transfer']

/** The longest text the search of the movements takes. */
const SEARCH_MAX_LENGTH = 1_000

export default async function MovementsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>
}) {
  const context = await requestContext()
  const { userId, today } = context
  const params = await searchParams
  const t = await getTranslations('movements')
  const format = await getFormat()
  // A ledger opens on its whole history, newest first and cut at a page: a
  // search then finds what is remembered without first guessing its date.
  const period = resolvePeriod({ t: await getTranslations('common.period'), format }, params, today, 'all')

  // The vocabulary first: a filter naming something this user does not own
  // (a stale link, a deleted category) is dropped rather than silently
  // returning an empty list the controls cannot explain.
  const [accounts, { actors }, categories, activities, { claims }, openInvoices, cards] = await Promise.all([
    accountsOf(context, {}),
    listActors(context, {}),
    categoriesOf(context, {}),
    listActivities(userId),
    openClaims(context, {}),
    outstandingInvoices(userId),
    cardsOf(context, {}),
  ])
  const known = (id: string | undefined, among: { id: string }[]) =>
    id && among.some((entry) => entry.id === id) ? id : undefined
  // `none` asks for what carries no value on that dimension, the way out of
  // the unset row of a ranking.
  const knownOrNone = (raw: string | undefined, among: { id: string }[]) =>
    raw === NONE ? null : known(idParam(raw), among)

  // The order is part of the framing, like the period and the filters, and it
  // is settled in SQL: the list comes a page at a time, so ordering what came back
  // would rank the page and pass it off as the ledger.
  const sort = sorter('sort', MOVEMENT_SORTS, DEFAULT_MOVEMENT_SORT, params)
  const reading = await currentReading(params, context)

  const selection: MovementSelection = {
    from: period.from,
    to: period.to,
    reading,
    kind: KINDS.includes(params.type as MovementKind) ? (params.type as MovementKind) : undefined,
    accountId: known(idParam(params.account), accounts),
    categoryId: knownOrNone(params.category, categories),
    actorId: known(idParam(params.actor), actors),
    activityId: knownOrNone(params.activity, activities),
    // Nobody types that much to find a movement: a longer text is cut, not refused.
    search: params.q?.slice(0, SEARCH_MAX_LENGTH),
    advances: ADVANCE_FILTERS.find((v) => v === params.advances),
    sort: sort.current,
  }

  // The first page only: the list asks for the following ones as it is read.
  const { movements, next, totals } = await movementsOf(context, { ...selection, totals: true })

  const accountName = new Map(accounts.map((a) => [a.id, a.name]))
  const actorName = new Map(actors.map((a) => [a.id, a.name]))

  // The claims to settle: outside the period on purpose, an advance from four
  // months ago is exactly the one that got forgotten. One line per person.
  const tl = await getTranslations('movements.links')
  const openClaimRows = claims.map((c) => ({
    shareId: c.id,
    debtor: actorName.get(c.debtorActorId) ?? '?',
    on: c.commitment
      ? tl('onFinancing', { label: c.commitment.label })
      : tl('onExpense', {
          label: actorName.get(c.movement!.actorId!) ?? '?',
          date: format.date(c.movement!.purchasedOn ?? c.movement!.happenedOn),
        }),
    account: accountName.get(c.accountId) ?? '?',
    owed: Number(c.amount.amount),
    refunded: Number(c.refunded.amount),
    remaining: Number(c.remaining.amount),
    plan: c.plan.map((line) => ({ dueOn: line.dueOn, amount: Number(line.amount.amount) })),
    nextDueOn: c.nextDue?.dueOn ?? null,
    nextDueAmount: c.nextDue && Number(c.nextDue.amount.amount),
    late: Number(c.late.amount),
  }))

  const [links, rows] = await Promise.all([
    linkChoices(context, claims, actorName),
    movementRows(context, movements, { accounts, actors, categories, cards }),
  ])
  const first = { rows, next }

  const { count, expense, income, transfer } = totals!
  const options = movementFormOptions({ accounts, actors, categories, activities, cards })

  return (
    // Declaring is a burst: the panel docks beside the list, so each line
    // sent lands in a table that stays readable next to it.
    <EntryDock>
      {/* A row opens its movement in the place the declaration takes. */}
      <MovementPanel {...options} links={links} today={today} from="movements">
        <PeriodHeader
          title={t('title')}
          period={period}
          reading={reading}
          actions={
            <EntrySheet label={t('declare')} title={t('declareTitle')}>
              <MovementForm
                {...options}
                links={links}
                invoices={openInvoices.map((i) => ({
                  id: i.id,
                  client: actorName.get(i.actorId) ?? '',
                  label: t('list.invoiceOption', {
                    name: i.reference ?? format.date(i.issuedOn),
                    remaining: format.eur(Number(i.remainingAmount), 2),
                  }),
                }))}
                today={today}
              />
            </EntrySheet>
          }
        >
          <MovementFilters
            accounts={options.accounts}
            categories={options.categories}
            actors={options.actors}
            activities={options.activities}
          />
        </PeriodHeader>

        <PageBody className="gap-6">
          <RefusedGesture message={params.error} />
          {openClaimRows.length > 0 && (
            <ActionCard label={t('list.toRecover')}>
              <OutstandingAdvances claims={openClaimRows} today={today} back={PATH} />
            </ActionCard>
          )}

          <div className="flex flex-col gap-2">
            {/* Not on an empty selection: "0 mouvement" would say twice what the
              empty line says. */}
            {count > 0 && (
              <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[12.5px]">
                <span className="text-muted-foreground">
                  {t.rich('list.count', {
                    count,
                    strong: (chunks) => (
                      <span className="font-semibold tabular text-foreground">{chunks}</span>
                    ),
                  })}
                </span>
                {Number(expense.amount) > 0 && (
                  <span className="text-faint">
                    {t.rich('list.expenses', {
                      value: format.eur(expense.amount),
                      amount: (chunks) => (
                        <span className="font-mono tabular text-muted-foreground">{chunks}</span>
                      ),
                    })}
                  </span>
                )}
                {Number(income.amount) > 0 && (
                  <span className="text-faint">
                    {t.rich('list.income', {
                      value: format.eur(income.amount),
                      amount: (chunks) => (
                        <span className="font-mono tabular text-muted-foreground">{chunks}</span>
                      ),
                    })}
                  </span>
                )}
                {Number(transfer.amount) > 0 && (
                  <span className="text-faint">
                    {t.rich('list.transfers', {
                      value: format.eur(transfer.amount),
                      amount: (chunks) => (
                        <span className="font-mono tabular text-muted-foreground">{chunks}</span>
                      ),
                    })}
                  </span>
                )}
              </div>
            )}

            <MovementList selection={selection} sorter={sort} first={first} total={count} />
          </div>
        </PageBody>
      </MovementPanel>
    </EntryDock>
  )
}
