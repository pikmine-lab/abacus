import {
  accounts as accountsOf,
  assets as assetsOf,
  commitments as commitmentsOf,
  operations as operationsOf,
  portfolio,
  portfolioHistory,
} from '@abacus/application'
import {
  COMMITMENT_SORTS,
  DEFAULT_COMMITMENT_SORT,
  DEFAULT_OPERATION_SORT,
  DEFAULT_POSITION_SORT,
  OPERATION_SORTS,
  POSITION_SORTS,
} from '@abacus/application/vocabulary'
import { listActivities } from '@abacus/core/services/catalog'
import Link from 'next/link'
import { getTranslations } from 'next-intl/server'
import { BalanceChart } from '@/components/balance-chart'
import { CommitmentRow } from '@/components/commitment-blocks'
import { CommitmentFocus } from '@/components/commitment-focus'
import { ActionCard, Block, Figure, FigureRow } from '@/components/composition'
import { EntryDock } from '@/components/entry-dock'
import { EntryMenu, EntrySheet } from '@/components/entry-sheet'
import { BAND } from '@/components/expense-list'
import { FoldSection } from '@/components/fold-section'
import {
  type AssetEntry,
  AssetRows,
  FollowForm,
  OperationForm,
  OperationRows,
} from '@/components/investment-forms'
import { InvestmentPlanForm, type PlacementOptions } from '@/components/investment-plan-forms'
import { MassFocus } from '@/components/mass-strip'
import { EmptyLine, PageBody, PageHeader, Rows } from '@/components/page-shell'
import { PendingOccurrences } from '@/components/pending-occurrences'
import { PositionList } from '@/components/position-list'
import { RefusedGesture } from '@/components/refused-gesture'
import { SortMenu } from '@/components/sort'
import { UrlTabs } from '@/components/url-tabs'
import { WindowTabs } from '@/components/window-tabs'
import { resolveChartWindow } from '@/lib/chart-window'
import { getFormat } from '@/lib/format-server'
import { requestContext } from '@/lib/request-context'
import { sorter } from '@/lib/sort'

export const dynamic = 'force-dynamic'

export async function generateMetadata() {
  const t = await getTranslations('investments')
  return { title: t('title') }
}

const PATH = '/investments'

/** How much of the journal the page shows at once. */
const OPERATION_PAGE = 30

export default async function InvestmentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>
}) {
  const context = await requestContext()
  const { userId, today: now } = context
  const t = await getTranslations('investments')
  const format = await getFormat()

  const params = await searchParams
  // The chart opens on what the placements made: their worth is the figure beside it.
  const reading = params.chart === 'value' ? 'value' : 'performance'
  // Three lists on the page, three orders: each writes its own parameter, so
  // ranking the holdings never reshuffles the journal under them.
  const positionSort = sorter('positions', POSITION_SORTS, DEFAULT_POSITION_SORT, params)
  const operationSort = sorter('operations', OPERATION_SORTS, DEFAULT_OPERATION_SORT, params)
  const planSort = sorter('plans', COMMITMENT_SORTS, DEFAULT_COMMITMENT_SORT, params)
  // Read before the rest, which shows the prices it brings up to date: they come
  // from the read, never from a scheduler, so whoever opens this page gets them as
  // fresh as the sources allow. A source that is down leaves the stored price in place.
  const held = await portfolio(context, { sort: positionSort.current })
  const [
    accounts,
    { assets },
    { days },
    { operations },
    { commitments, totals: committed, pending },
    activities,
  ] = await Promise.all([
    accountsOf(context, {}),
    assetsOf(context, {}),
    // The first operation is where the curve can start at all.
    held.since
      ? portfolioHistory(context, {
          from: resolveChartWindow(params, now, held.since).from,
          to: now,
          days: true,
          // `portfolio` has just done it.
          refresh: false,
        })
      : { days: null },
    operationsOf(context, { sort: operationSort.current, limit: OPERATION_PAGE }),
    // Cancelled ones left out: a stopped placement is history, and this page
    // is read for what is running.
    commitmentsOf(context, { sort: planSort.current }),
    listActivities(userId),
  ])
  const investmentAccounts = accounts.filter((a) => a.behavior === 'investment' && !a.closedOn)
  const assetNames = new Map(assets.map((a) => [a.id, a.name]))
  const accountNames = new Map(accounts.map((a) => [a.id, a.name]))

  const series = days ?? []
  const { value, gain, netContributions, totalReturn, unpriced, positionCount } = held.totals
  // The split is read across accounts; a line names its account only when
  // more than one holds something, since otherwise every line would say the same.
  const holdingAccounts = held.accounts.filter((a) => a.positionCount > 0).length

  const assetEntries: AssetEntry[] = assets.map((asset) => ({
    id: asset.id,
    name: asset.name,
    pricing: asset.instrument ? `${asset.instrument.priceSource} · ${asset.instrument.priceSourceRef}` : null,
    isin: asset.instrument?.isin ?? null,
    followed: !asset.held,
    nature: asset.nature,
  }))
  const prices = new Map(assets.map((a) => [a.id, a.price?.amount ?? null]))
  const followed = assetEntries
    .filter((a) => a.followed)
    .map((a) => ({ ...a, price: prices.get(a.id) ?? null }))

  // Scheduled placements: declared once here, and each occurrence confirmed
  // here too, because that confirmation buys.
  const plans = commitments.filter((c) => c.kind === 'investment_plan')
  const pendingPlacements = pending.filter((p) => p.placement !== null)
  const placementOptions: PlacementOptions = {
    accounts: accounts.filter((a) => !a.closedOn).map((a) => ({ id: a.id, name: a.name })),
    investmentAccounts: investmentAccounts.map((a) => ({ id: a.id, name: a.name })),
    assets: assetEntries,
    activities: activities.map((a) => ({ id: a.id, name: a.name })),
  }
  // The row's shared correction panel reads its references from here; a
  // placement carries no actor and no category, so those lists stay empty.
  const commitmentOptions = {
    accounts: placementOptions.accounts,
    actors: [],
    categories: [],
    activities: placementOptions.activities,
  }

  // The two rarer entries, declared once: written out beside the frequent one
  // on a wide screen, gathered behind one menu on a phone, where the header
  // has room for a single named button.
  const followEntry = {
    label: t('page.follow.title'),
    title: t('page.follow.title'),
    description: t('page.follow.description'),
    content: <FollowForm />,
  }
  const planEntry = {
    label: t('page.plan.label'),
    title: t('page.plan.title'),
    description: t('page.plan.description'),
    content: <InvestmentPlanForm options={placementOptions} today={now} />,
  }
  const entry = (
    <>
      <div className="contents max-sm:hidden">
        <EntrySheet
          label={t('page.follow.label')}
          title={followEntry.title}
          description={followEntry.description}
          variant="outline"
        >
          {followEntry.content}
        </EntrySheet>
        <EntrySheet
          label={planEntry.label}
          title={planEntry.title}
          description={planEntry.description}
          variant="outline"
        >
          {planEntry.content}
        </EntrySheet>
      </div>
      <div className="contents sm:hidden">
        <EntryMenu label={t('page.otherEntries')} entries={[followEntry, planEntry]} />
      </div>
      <EntrySheet
        label={t('page.operation.label')}
        short={t('page.operation.short')}
        title={t('page.operation.title')}
        description={t('page.operation.description')}
      >
        <OperationForm
          accounts={investmentAccounts.map((a) => ({ id: a.id, name: a.name }))}
          assets={assetEntries}
          today={now}
        />
      </EntrySheet>
    </>
  )

  return (
    // Operations are declared in bursts: the panel docks beside the page, so
    // each one sent lands in a journal that stays readable next to it.
    <EntryDock>
      <PageHeader title={t('title')}>{investmentAccounts.length > 0 && entry}</PageHeader>

      {/* One container for the band and the list, so the list's figures line up under its split. */}
      <PageBody className="@container gap-10">
        {/* A movement tied to a commitment lands on its row. */}
        <CommitmentFocus />
        <RefusedGesture message={params.error} />
        {investmentAccounts.length === 0 ? (
          <EmptyLine>
            {t.rich('page.noAccount', {
              link: (chunks) => (
                <Link href="/accounts" className="text-primary hover:underline">
                  {chunks}
                </Link>
              ),
            })}
          </EmptyLine>
        ) : held.since === null && assets.length === 0 && plans.length === 0 ? (
          // One line, and the panels the header already carries: a title, a
          // description and a sentence all saying "nothing yet" said it thrice.
          <EmptyLine>{t('page.firstBuy')}</EmptyLine>
        ) : (
          <>
            {/* The figure that dominates with what it rests on under it, beside
                what waits on the user: the placements that fell. */}
            <div className={BAND}>
              <div className="flex min-w-0 flex-col gap-4">
                <Figure
                  hero
                  label={t('words.value')}
                  value={Number(value.amount)}
                  delta={
                    positionCount > 0 && gain
                      ? { value: Number(gain.amount), label: t('page.unrealized') }
                      : undefined
                  }
                  note={
                    <>
                      {/* A gain short of a price is not said, and not left out either: a dash. */}
                      {positionCount > 0 && !gain && <span className="block">— {t('page.unrealized')}</span>}
                      {unpriced > 0 ? t('page.valueHintUnpriced', { count: unpriced }) : t('page.valueHint')}
                    </>
                  }
                />
                <FigureRow compact>
                  <Figure
                    compact
                    signed
                    label={t('words.performance')}
                    value={totalReturn && Number(totalReturn.amount)}
                    // The method is the number: what it includes, and what it is
                    // measured against. Naming the contributions is what makes it
                    // checkable by hand.
                    note={
                      totalReturn === null
                        ? t('page.performanceMissing')
                        : t('page.performanceHint', { amount: format.eur(netContributions.amount) })
                    }
                  />
                  {/* Counted apart, never beside the committed costs: this money
                      stays the user's, it only changes form. */}
                  {plans.length > 0 && (
                    <Figure
                      compact
                      label={t('page.scheduled')}
                      value={Number(committed.monthlyInvested.amount)}
                      per={t('page.perMonth')}
                      note={t('page.scheduledYearly', {
                        amount: format.eur(committed.yearlyInvested.amount),
                      })}
                    />
                  )}
                </FigureRow>
              </div>
              {/* An occurrence waiting to be confirmed is work to do: it never
                  waits behind the plans' fold. Beside the figure, the card never
                  runs longer than it and scrolls within; stacked, it takes the
                  room it needs. */}
              {pendingPlacements.length > 0 && (
                <div className="relative min-h-0">
                  <div className="flex flex-col @4xl:absolute @4xl:inset-x-0 @4xl:top-0 @4xl:max-h-full">
                    <ActionCard label={t('page.toConfirm')} scrolls>
                      <PendingOccurrences
                        back={PATH}
                        today={now}
                        aheadInPanel
                        items={pendingPlacements.map((p) => ({
                          commitmentId: p.commitmentId,
                          installmentId: p.installmentId,
                          label: p.label,
                          dueOn: p.dueOn,
                          periodUnit: p.periodUnit,
                          ahead: p.ahead,
                          amount: Number(p.amount.amount),
                          currency: p.amount.currency,
                          incoming: false,
                          account: accountNames.get(p.accountId) ?? '',
                          placement: {
                            targetAccount: accountNames.get(p.placement!.targetAccountId) ?? '',
                            asset: assetNames.get(p.placement!.assetId ?? '') ?? '',
                          },
                        }))}
                      />
                    </ActionCard>
                  </div>
                </div>
              )}
            </div>

            {series.some((p) => Number(p.holdings.amount) > 0) && (
              // The selected reading names the block: a title over a tab saying
              // the same word said it twice.
              <section aria-label={t('page.evolution.title')} className="flex min-w-0 flex-col gap-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <UrlTabs
                    param="chart"
                    fallback="performance"
                    ariaLabel={t('page.evolution.readingLabel')}
                    options={[
                      { value: 'performance', label: t('words.performance') },
                      { value: 'value', label: t('words.value') },
                    ]}
                  />
                  <div className="ml-auto">
                    <WindowTabs />
                  </div>
                </div>
                {reading === 'performance' ? (
                  // The contributions laid flat. Drawn this way the curve does
                  // not jump when money comes in (both series rise by the same
                  // amount), so every move it makes is one the market made.
                  <BalanceChart
                    lines={[{ id: 'performance', name: t('words.performance') }]}
                    rows={series.map((point) => ({
                      day: point.day,
                      lineId: 'performance',
                      balance: Number(point.performance.amount),
                    }))}
                    today={now}
                    baseline={{ value: 0, name: t('words.contributions') }}
                    ariaLabel={t('page.evolution.performanceAria')}
                  />
                ) : (
                  <BalanceChart
                    lines={[
                      { id: 'value', name: t('words.value') },
                      { id: 'contributions', name: t('words.contributions') },
                    ]}
                    rows={series.flatMap((point) => [
                      { day: point.day, lineId: 'value', balance: Number(point.value.amount) },
                      {
                        day: point.day,
                        lineId: 'contributions',
                        balance: Number(point.contributions.amount),
                      },
                    ])}
                    today={now}
                    ariaLabel={t('page.evolution.valueAria')}
                  />
                )}
              </section>
            )}

            {positionCount > 0 && (
              <MassFocus>
                <PositionList
                  masses={held.masses}
                  total={Number(held.totals.holdings.amount)}
                  sorter={positionSort}
                  accountNames={holdingAccounts > 1 ? accountNames : null}
                />
              </MassFocus>
            )}

            {/* The accounts keep what the masses cannot say: their own worth,
                and the cash beside the holdings. */}
            <Block label={t('page.accounts')}>
              <FigureRow compact>
                {held.accounts.map((account) => (
                  <Figure
                    compact
                    key={account.accountId}
                    label={account.name}
                    value={Number(account.value.amount)}
                    note={
                      Number(account.cash.amount) < 0
                        ? t('page.toFund', { cash: format.eur(-Number(account.cash.amount), 2) })
                        : account.positionCount === 0
                          ? t('page.noPositionShort')
                          : t('page.inCash', { cash: format.eur(account.cash.amount, 2) })
                    }
                  />
                ))}
              </FigureRow>
            </Block>

            {followed.length > 0 && (
              <Block label={t('page.followed.title')}>
                <AssetRows assets={followed} />
              </Block>
            )}

            {/* Declared once and reread rarely: folded, so it does not push
                down what the page is opened for. */}
            {plans.length > 0 && (
              <FoldSection
                title={t('page.plans.title')}
                description={t('page.plans.count', { count: plans.length })}
                action={
                  plans.length > 1 && (
                    <SortMenu
                      sorter={planSort}
                      options={[
                        { field: 'monthly', label: t('page.plans.sorts.monthly') },
                        { field: 'amount', label: t('page.plans.sorts.amount') },
                        { field: 'next', label: t('page.plans.sorts.next') },
                        { field: 'label', label: t('words.name') },
                      ]}
                    />
                  )
                }
              >
                <Rows>
                  {plans.map((plan) => (
                    <CommitmentRow
                      key={plan.id}
                      commitment={plan}
                      showJudgment={false}
                      today={now}
                      options={commitmentOptions}
                      placement={{
                        options: placementOptions,
                        assetName: assetNames.get(plan.assetId ?? '') ?? '',
                      }}
                    />
                  ))}
                </Rows>
              </FoldSection>
            )}

            <Block
              label={t('words.operations')}
              className="gap-2"
              // What the slice holds depends on the order it was cut in, so it
              // is named rather than left to be assumed.
              qualifier={
                operationSort.current.field === 'date' && operationSort.current.direction === 'desc'
                  ? t('page.latest', { count: OPERATION_PAGE })
                  : t('page.atMost', { count: OPERATION_PAGE })
              }
            >
              {operations.length === 0 ? (
                <EmptyLine>{t('page.noOperation')}</EmptyLine>
              ) : (
                <OperationRows
                  today={now}
                  sorter={operationSort}
                  operations={operations.map((operation) => ({
                    id: operation.id,
                    type: operation.type,
                    operatedOn: operation.operatedOn,
                    quantity: operation.quantity,
                    amount: operation.amount.amount,
                    note: operation.note,
                    accountId: operation.accountId,
                    accountName: accountNames.get(operation.accountId) ?? '',
                    assetName: operation.assetId ? (assetNames.get(operation.assetId) ?? null) : null,
                  }))}
                  accounts={investmentAccounts.map((a) => ({ id: a.id, name: a.name }))}
                />
              )}
            </Block>
          </>
        )}
      </PageBody>
    </EntryDock>
  )
}
