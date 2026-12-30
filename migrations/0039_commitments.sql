-- What a person is engaged to pay, or to be paid, moves to the schema of its
-- module, and the movement that paid an occurrence gets its link there (issue #192).
--
-- `commitments` holds the subscriptions, the financings and the investment
-- plans, what happened to each, and the schedule of the financings. The tables
-- keep their names for as long as a query of packages/core names them without a
-- schema: the search_path of the connection finds them here. Their rows are not
-- copied, they move with the tables, and everything that points at them keeps
-- pointing at the same rows, the views of the refunds and the reserves included.
--
-- The image in service reads and writes these tables until the new one takes
-- over, and again after a roll back: nothing it relies on is removed here.

-- Every lock is taken before anything changes, by short attempts that let go of
-- them all. A page reads several of these tables in one query, and correcting a
-- movement writes several of them in one transaction: either may hold one this
-- migration waits for while waiting for one this migration holds. Postgres
-- settles that after a second by failing one of them, so an attempt gives up
-- before, and the page goes through.
--
-- The order is the one the module locks its rows in: the commitment, then its
-- installments, then the movement. Movements are still read meanwhile.
do $$
declare started timestamptz; left_ms integer; name text;
begin
  for attempt in 1..60 loop
    begin
      started := clock_timestamp();
      foreach name in array array['public.commitment','public.commitment_event',
                                  'public.financing_installment','ledger.movement'] loop
        left_ms := 800 - (extract(epoch from clock_timestamp() - started) * 1000)::integer;
        if left_ms < 1 then raise lock_not_available; end if;
        perform set_config('lock_timeout', left_ms || 'ms', true);
        execute format('lock table %s in %s mode', name::regclass,
          case when name = 'ledger.movement' then 'share row exclusive' else 'access exclusive' end);
      end loop;
      perform set_config('lock_timeout', '0', true);
      return;
    exception when lock_not_available then
      perform pg_sleep(0.05 + random() * 0.1);
    end;
  end loop;
  raise exception 'could not lock the commitment tables: nothing was changed, run the deployment again';
end $$;

create schema commitments;

alter table public.commitment set schema commitments;
alter table public.commitment_event set schema commitments;
alter table public.financing_installment set schema commitments;

-- The movement that paid an occurrence, and the commitment it paid. A movement
-- pays one commitment at most. It takes the place of ledger.movement.commitment_id,
-- so that the ledger no longer has to know what a commitment is.
--
-- That column is still written beside it, for what packages/core still reads and
-- for the image in service, which knows nothing else. A link that image writes
-- is therefore missing here until the next one starts and catches up.
--
-- Deleting the movement takes its link away. The module does it itself, before
-- the ledger deletes the movement; the cascade is for the image in service, which
-- could delete no payment otherwise. It becomes a refusal in the migration that
-- removes ledger.movement.commitment_id.
create table commitments.payment (
  movement_id uuid primary key references ledger.movement(id) on delete cascade,
  commitment_id uuid not null references commitments.commitment(id)
);
create index payment_commitment on commitments.payment (commitment_id);

insert into commitments.payment (movement_id, commitment_id)
select id, commitment_id from ledger.movement where commitment_id is not null;

-- Reconciliation. The first gap undoes the whole migration, and the message
-- names rows by their identifiers alone: it ends in the public log of a deployment.
do $$
declare gaps text;
begin
  select string_agg(gap, '; ' order by gap) into gaps
  from (
    select format('user %s: movement %s and its payment differ', m.user_id, m.id) as gap
    from ledger.movement m
    left join commitments.payment p on p.movement_id = m.id
    where m.commitment_id is distinct from p.commitment_id
    union all
    select format('user %s: movement %s pays commitment %s of someone else', m.user_id, m.id, c.id)
    from commitments.payment p
    join ledger.movement m on m.id = p.movement_id
    join commitments.commitment c on c.id = p.commitment_id
    where m.user_id <> c.user_id
    union all
    select format('user %s: installment %s is settled by movement %s, which does not pay its commitment',
                  c.user_id, i.id, i.movement_id)
    from commitments.financing_installment i
    join commitments.commitment c on c.id = i.commitment_id
    left join commitments.payment p on p.movement_id = i.movement_id
    where i.movement_id is not null and p.commitment_id is distinct from i.commitment_id
    limit 20
  ) found;
  if gaps is not null then
    raise exception 'reconciliation_gap: %', gaps;
  end if;
end $$;

-- What a commitment, its history and its schedule may hold is a rule, and rules
-- live in the module (packages/commitments/src). The database keeps the
-- structure, the key that keeps the account a plan feeds an investment account
-- included.
--
-- Three stay for now, listed under `schemaLogic` in architecture/legacy.json:
-- the image in service relies on the database alone to refuse an amount that
-- rounds to zero, on a commitment or on an installment, and a judgment that does
-- not exist.
alter table commitments.commitment
  drop constraint commitment_actor_unless_internal,
  drop constraint commitment_card_on_expense,
  drop constraint commitment_direction_check,
  drop constraint commitment_financing_fields,
  drop constraint commitment_financing_outgoing,
  drop constraint commitment_financing_plain,
  drop constraint commitment_installments_total_check,
  drop constraint commitment_investment_plan_fields,
  drop constraint commitment_investment_plan_only,
  drop constraint commitment_investment_plan_outgoing,
  drop constraint commitment_investment_plan_plain,
  drop constraint commitment_kind_check,
  drop constraint commitment_period_count_check,
  drop constraint commitment_period_unit_check,
  drop constraint commitment_subscription_fields,
  drop constraint commitment_target_account_behavior_check,
  drop constraint commitment_target_carries_its_behavior,
  drop constraint commitment_target_is_not_the_source,
  drop constraint commitment_total_amount_check;
alter table commitments.commitment_event
  drop constraint commitment_event_account_changed_has_account,
  drop constraint commitment_event_amount_has_currency,
  drop constraint commitment_event_type_check;
alter table commitments.financing_installment
  drop constraint financing_installment_position_check;
