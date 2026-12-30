-- Accounts, movements, balance checks, cards, actors and categories move to the
-- schema of their module, and the cash an investment operation moves gets a row
-- of its own there (issue #192).
--
-- `ledger` is what happened to the money of a person, account by account. The
-- tables keep their names for as long as a query of packages/core names them
-- without a schema: the search_path of the connection finds them here. Their
-- rows are not copied, they move with the tables, and everything that points at
-- them keeps pointing at the same rows.
--
-- The image in service reads and writes these tables until the new one takes
-- over, and again after a roll back: nothing it relies on is removed here.

-- Every lock is taken before anything changes, by short attempts that let go of
-- them all. A page reads several of these tables in one query: it may hold one
-- this migration waits for while waiting for one this migration holds. Postgres
-- settles that after a second by failing either of them, so an attempt gives up
-- before, and the page goes through.
do $$
declare started timestamptz; left_ms integer; name text;
begin
  for attempt in 1..60 loop
    begin
      started := clock_timestamp();
      foreach name in array array['account','movement','balance_check','card','card_statement',
                                  'actor','actor_alias','category','investment_operation','auth_user'] loop
        left_ms := 800 - (extract(epoch from clock_timestamp() - started) * 1000)::integer;
        if left_ms < 1 then raise lock_not_available; end if;
        perform set_config('lock_timeout', left_ms || 'ms', true);
        execute format('lock table %I in %s mode', name,
          case when name = 'auth_user' then 'share row exclusive' else 'access exclusive' end);
      end loop;
      perform set_config('lock_timeout', '0', true);
      return;
    exception when lock_not_available then
      perform pg_sleep(0.05 + random() * 0.1);
    end;
  end loop;
  raise exception 'could not lock the ledger tables: nothing was changed, run the deployment again';
end $$;

-- What every account holds before anything moves, computed as the image in
-- service computes it: from the operations themselves. The opening counts
-- whatever its day, here as in the comparison below, so an account opened in
-- the future is no gap.
create temporary table balance_before on commit drop as
select a.id as account_id,
       a.opening_balance
       + coalesce((
           select sum(case when m.target_account_id = a.id then m.amount else -m.amount end)
           from movement m
           left join card_statement s on s.id = m.card_statement_id
           where (m.source_account_id = a.id or m.target_account_id = a.id)
             and (m.card_statement_id is null or s.debited_on is not null)
         ), 0)
       + coalesce((
           select sum(case when o.type in ('sell', 'dividend') then o.amount else -o.amount end)
           from investment_operation o
           where o.account_id = a.id
         ), 0) as balance
from account a;

create schema ledger;

alter table account set schema ledger;
alter table movement set schema ledger;
alter table balance_check set schema ledger;
alter table card set schema ledger;
alter table card_statement set schema ledger;
alter table actor set schema ledger;
alter table actor_alias set schema ledger;
alter table category set schema ledger;

-- Money that entered or left an account without a movement: today, the cash
-- side of an investment operation. A balance is the opening, the movements and
-- these, so the ledger answers for a balance without knowing what an operation
-- is.
--
-- The amount is signed, positive when the account receives. It is never zero:
-- what moves no money has no entry.
--
-- The entry does not say what it comes from. What records one keeps its
-- identifier, and answers for correcting it and deleting it along with itself.
create table ledger.cash_entry (
  id uuid primary key default gen_random_uuid(),
  user_id text not null references auth_user(id),
  account_id uuid not null references ledger.account(id),
  happened_on date not null,
  amount numeric(12,2) not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index cash_entry_account on ledger.cash_entry (account_id, happened_on);
create index cash_entry_user on ledger.cash_entry (user_id);

-- An entry belongs to one operation at most. An operation without an entry was
-- recorded by an image that does not know this column: catchUpCashEntries, in
-- packages/application, writes the entry when the next image starts.
alter table investment_operation
  add column cash_entry_id uuid unique references ledger.cash_entry(id);

with entry as materialized (
  select o.id as operation_id, gen_random_uuid() as id, o.user_id, o.account_id, o.operated_on,
         case when o.type in ('sell', 'dividend') then o.amount else -o.amount end as amount
  from investment_operation o
), recorded as (
  insert into ledger.cash_entry (id, user_id, account_id, happened_on, amount)
  select id, user_id, account_id, operated_on, amount from entry
)
update investment_operation o set cash_entry_id = entry.id
from entry
where entry.operation_id = o.id;

-- Reconciliation. The first gap undoes the whole migration, and the message
-- names rows by their identifiers alone: it ends in the public log of a deployment.
do $$
declare gaps text;
begin
  select string_agg(gap, '; ' order by gap) into gaps
  from (
    select format('user %s: operation %s and its cash entry differ', o.user_id, o.id) as gap
    from investment_operation o
    left join ledger.cash_entry e on e.id = o.cash_entry_id
    where (e.user_id, e.account_id, e.happened_on, e.amount) is distinct from
          (o.user_id, o.account_id, o.operated_on,
           case when o.type in ('sell', 'dividend') then o.amount else -o.amount end)
    union all
    select format('user %s: cash entry %s comes from no operation', e.user_id, e.id)
    from ledger.cash_entry e
    where not exists (select from investment_operation o where o.cash_entry_id = e.id)
    union all
    select format('user %s: the balance of account %s changed', a.user_id, a.id)
    from ledger.account a
    left join balance_before b on b.account_id = a.id
    where b.balance is distinct from
          a.opening_balance
          + coalesce((
              select sum(case when m.target_account_id = a.id then m.amount else -m.amount end)
              from ledger.movement m
              left join ledger.card_statement s on s.id = m.card_statement_id
              where (m.source_account_id = a.id or m.target_account_id = a.id)
                and (m.card_statement_id is null or s.debited_on is not null)
            ), 0)
          + coalesce((select sum(e.amount) from ledger.cash_entry e where e.account_id = a.id), 0)
    limit 20
  ) found;
  if gaps is not null then
    raise exception 'reconciliation_gap: %', gaps;
  end if;
end $$;

-- What an account, a movement, a card or an actor may hold is a rule, and rules
-- live in the module (packages/ledger/src), or in packages/core for the links a
-- movement keeps with what has no module yet. The database keeps the structure.
--
-- Four stay for now, listed under `schemaLogic` in architecture/legacy.json:
-- the image in service relies on the database alone to refuse an amount that is
-- not positive, a behavior or a debit mode that does not exist. So do the
-- generated columns `kind` and `counted_in_month`, which packages/core reads.
alter table ledger.account
  drop constraint account_opening_needs_its_day;
alter table ledger.actor
  drop constraint actor_invoice_vat_rate_check,
  drop constraint actor_invoice_withholding_rate_check;
alter table ledger.card
  drop constraint card_debit_day_check,
  drop constraint card_debit_shift_check,
  drop constraint card_expiry_is_a_month,
  drop constraint card_schedule_matches_mode,
  drop constraint card_statement_day_check,
  drop constraint card_statement_shift_check;
alter table ledger.card_statement
  drop constraint card_statement_debited_after_cut_off,
  drop constraint card_statement_due_after_cut_off;
alter table ledger.movement
  drop constraint movement_accrual_is_a_month,
  drop constraint movement_deferred_purchase_whole,
  drop constraint movement_invoice_is_income,
  drop constraint movement_levy_due_whole,
  drop constraint movement_levy_entry_check,
  drop constraint movement_levy_instalment_check,
  drop constraint movement_original_is_foreign,
  drop constraint movement_original_is_paired,
  drop constraint movement_purchase_before_debit,
  drop constraint movement_refund_has_no_card,
  drop constraint movement_refund_is_income,
  drop constraint movement_reserve_has_no_card,
  drop constraint movement_reserve_is_income,
  drop constraint movement_reserve_or_refund,
  drop constraint movement_single_source,
  drop constraint movement_single_target,
  drop constraint movement_statement_needs_card,
  drop constraint movement_touches_owned_account,
  drop constraint movement_transfer_has_no_accrual,
  drop constraint movement_transfer_has_no_card,
  drop constraint movement_transfer_has_no_category,
  drop constraint movement_transfer_has_no_vat,
  drop constraint movement_transfer_is_never_ghost,
  drop constraint movement_vat_amount_check,
  drop constraint movement_vat_within_amount;
