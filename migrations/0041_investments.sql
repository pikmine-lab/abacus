-- What a person holds moves to the schema of its module: the assets they hold or
-- follow, the prices they typed for them, the operations inside their investment
-- accounts, and what a scheduled placement buys (issue #192).
--
-- The three tables keep their names for as long as a query of packages/core names
-- them without a schema: the search_path of the connection finds them here. Their
-- rows are not copied, they move with the tables, and everything that points at
-- them keeps pointing at the same rows.
--
-- The image in service reads and writes these tables until the new one takes
-- over, and again after a roll back: nothing it relies on is removed here. An image
-- older than that one cannot serve on this schema: it reads the views dropped below.

-- Every lock is taken before anything changes, by short attempts that let go of
-- them all. A page reads several of these tables in one query, and a gesture writes
-- several of them in one transaction: either may hold one this migration waits for
-- while waiting for one this migration holds. Postgres settles that after a second
-- by failing one of them, so an attempt gives up before, and the page goes through.
--
-- The order is the one the modules lock their rows in: the commitment, the account,
-- the movement and its cash entry, the share, then the asset and the operation. All
-- are kept from reads as well as from writes, and at once: a key that changes below
-- takes that lock on the table it points at too, and asking for more on a table
-- already held would fail a gesture that has read it and is about to write it.
do $$
declare started timestamptz; left_ms integer; name text;
begin
  for attempt in 1..60 loop
    begin
      started := clock_timestamp();
      foreach name in array array['commitments.commitment','commitments.financing_installment',
                                  'ledger.account','ledger.movement','ledger.cash_entry',
                                  'recoveries.advance_share','recoveries.advance_share_installment',
                                  'public.asset','public.asset_price','public.investment_operation'] loop
        left_ms := 800 - (extract(epoch from clock_timestamp() - started) * 1000)::integer;
        if left_ms < 1 then raise lock_not_available; end if;
        perform set_config('lock_timeout', left_ms || 'ms', true);
        execute format('lock table %s in access exclusive mode', name::regclass);
      end loop;
      perform set_config('lock_timeout', '0', true);
      return;
    exception when lock_not_available then
      perform pg_sleep(0.05 + random() * 0.1);
    end;
  end loop;
  raise exception 'could not lock the tables of the investments: nothing was changed, run the deployment again';
end $$;

create schema investments;

alter table public.asset set schema investments;
alter table public.asset_price set schema investments;
alter table public.investment_operation set schema investments;

-- What a scheduled placement buys: one asset, which another may replace and which is
-- never taken away. It takes the place of asset_id on commitments.commitment, so that
-- the commitments no longer have to know what an asset is.
--
-- That column is still written beside it, by mirrorPlan of packages/core, for the
-- image in service, which knows nothing else. A link that image writes is therefore
-- missing or different over here, until the next start or the next gesture on that
-- placement brings this table back in line (alignPlans). The column goes, with its key
-- and its index, in the last migration of issue #192, once no image that may serve
-- again reads it.
--
-- The key on the asset takes the link away with it, for that image alone: it passes a
-- placement to another asset on the column, then forgets the former one, which this
-- table still names. Only such a link can go: as long as the column names an asset, its
-- own key refuses to let it be deleted. The cascade becomes a refusal in the migration
-- that removes the column, since it would then take a true link away.
create table investments.plan (
  commitment_id uuid primary key references commitments.commitment(id),
  asset_id uuid not null references investments.asset(id) on delete cascade
);
create index plan_asset on investments.plan (asset_id);

insert into investments.plan (commitment_id, asset_id)
select id, asset_id from commitments.commitment where asset_id is not null;

-- Reconciliation. The first gap undoes the whole migration, and the message
-- names rows by their identifiers alone: it ends in the public log of a deployment.
--
-- A sale dated before the purchase that covers it is no gap, nor is a holding sold
-- below zero: both may have been recorded, and stay readable and correctable.
do $$
declare gaps text;
begin
  select string_agg(gap, '; ' order by gap) into gaps
  from (
    select format('user %s: commitment %s and the asset it buys differ', c.user_id, c.id) as gap
    from commitments.commitment c
    left join investments.plan p on p.commitment_id = c.id
    where c.asset_id is distinct from p.asset_id
    union all
    select format('user %s: scheduled placement %s buys no asset', c.user_id, c.id)
    from commitments.commitment c
    where c.kind = 'investment_plan' and c.asset_id is null
    union all
    select format('user %s: commitment %s buys asset %s of someone else', c.user_id, c.id, a.id)
    from investments.plan p
    join commitments.commitment c on c.id = p.commitment_id
    join investments.asset a on a.id = p.asset_id
    where c.user_id <> a.user_id
    union all
    select format('user %s: operation %s is about asset %s of someone else', o.user_id, o.id, a.id)
    from investments.investment_operation o
    join investments.asset a on a.id = o.asset_id
    where o.user_id <> a.user_id
    union all
    select format('user %s: operation %s is on account %s of someone else', o.user_id, o.id, a.id)
    from investments.investment_operation o
    join ledger.account a on a.id = o.account_id
    where o.user_id <> a.user_id
    union all
    select format('user %s: operation %s was paid by movement %s of someone else', o.user_id, o.id, m.id)
    from investments.investment_operation o
    join ledger.movement m on m.id = o.movement_id
    where o.user_id <> m.user_id
    union all
    select format('user %s: operation %s and its cash entry differ', o.user_id, o.id)
    from investments.investment_operation o
    left join ledger.cash_entry e on e.id = o.cash_entry_id
    where (e.user_id, e.account_id, e.happened_on, e.amount) is distinct from
          (o.user_id, o.account_id, o.operated_on,
           case when o.type in ('sell', 'dividend') then o.amount else -o.amount end)
    union all
    select format('user %s: cash entry %s comes from no operation', e.user_id, e.id)
    from ledger.cash_entry e
    where not exists (select from investments.investment_operation o where o.cash_entry_id = e.id)
    limit 20
  ) found;
  if gaps is not null then
    raise exception 'reconciliation_gap: %', gaps;
  end if;
end $$;

-- An operation is on an investment account. The module sees to it: it holds the
-- account before it writes the operation (operations.ts, through holdAccounts of the
-- ledger), and the ledger refuses to change the behavior of an account that carries
-- operations. The key therefore points at the account alone. account_behavior stays
-- with its default and says nothing any more: the image in service does not read it,
-- and it goes in the migration of step 7.
--
-- The key of a commitment on the account it feeds keeps the behavior with it until
-- then: the image in service has no other way to refuse that change.
--
-- A movement is not deleted under the operation it paid for: whoever deletes one
-- detaches the operation first, which stays without it, and so does the image in
-- service.
alter table investments.investment_operation
  drop constraint investment_operation_account_id_account_behavior_fkey,
  drop constraint investment_operation_movement_id_fkey,
  add constraint investment_operation_account_id_fkey
    foreign key (account_id) references ledger.account(id),
  add constraint investment_operation_movement_id_fkey
    foreign key (movement_id) references ledger.movement(id);

-- What an asset and an operation may hold is a rule, and rules live in the module
-- (packages/investments/src). operations.ts sees to it that a purchase or a sale has
-- an asset and a quantity, that a dividend has an asset, and that nothing else moves
-- a quantity. assets.ts sees to it that a price is never negative, that a typed price
-- has its day, that a quoted asset has none, and that an asset has either a source or
-- a nature. The database keeps the structure: a person names an asset once and holds
-- an instrument once, a movement pays for one operation, an operation has one cash
-- entry, and the typed prices of an asset go with it.
--
-- Four stay for now, listed under `schemaLogic` in architecture/legacy.json: the image
-- in service relies on the database alone to refuse an amount or a quantity that
-- rounds to zero, and a type or a nature it does not know. They go in the migration of
-- step 7, which also makes cash_entry_id required.
alter table investments.investment_operation
  drop constraint investment_operation_account_behavior_check,
  drop constraint investment_operation_trade_has_asset_and_quantity,
  drop constraint investment_operation_dividend_has_asset,
  drop constraint investment_operation_quantity_is_a_trade;
alter table investments.asset
  drop constraint asset_manual_price_check,
  drop constraint asset_manual_price_is_dated,
  drop constraint asset_manual_price_has_no_instrument,
  drop constraint asset_nature_replaces_instrument;
alter table investments.asset_price drop constraint asset_price_price_check;

-- No image that may serve again relies on the database for these rules. The modules
-- refuse what rounds to zero: declare.ts, schedule.ts and changes.ts of
-- packages/commitments for a price and a line of a schedule, shares.ts of
-- packages/recoveries for a share and a line of its plan. The entry of the judgment
-- of a subscription refuses one it does not know.
alter table commitments.commitment
  drop constraint commitment_amount_check,
  drop constraint commitment_judgment_check;
alter table commitments.financing_installment drop constraint financing_installment_amount_check;
alter table recoveries.advance_share drop constraint advance_share_amount_check;
alter table recoveries.advance_share_installment
  drop constraint advance_share_installment_amount_check;

-- What came back on an expense, what a reserve holds and what covers a financing are
-- computed by packages/recoveries (net.ts). Together, since they read one another.
drop view public.share_refund, public.reserve_draw, public.expense_refund, public.reserve_release,
          public.commitment_reserve, public.financing_coverage;
