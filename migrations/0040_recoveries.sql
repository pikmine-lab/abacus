-- What comes back on what a person spends moves to the schema of its module: who
-- owes a part of an expense or of a commitment, and what each income pays back or
-- was received for (issue #192).
--
-- `recoveries` holds the shares others owe, with the plan each is paid back on.
-- The two tables keep their names for as long as a query of packages/core names
-- them without a schema: the search_path of the connection finds them here. Their
-- rows are not copied, they move with the tables, and everything that points at
-- them keeps pointing at the same rows, the views of the refunds and the reserves
-- included.
--
-- The image in service reads and writes these tables until the new one takes
-- over, and again after a roll back: nothing it relies on is removed here. The six
-- views stay for it, share_refund, reserve_draw, expense_refund, reserve_release,
-- commitment_reserve and financing_coverage: they go in the migration of step 6,
-- once no image that may serve again reads them.

-- Every lock is taken before anything changes, by short attempts that let go of
-- them all. A page reads several of these tables in one query, through the views,
-- and correcting a movement writes several of them in one transaction: either may
-- hold one this migration waits for while waiting for one this migration holds.
-- Postgres settles that after a second by failing one of them, so an attempt gives
-- up before, and the page goes through.
--
-- The order is the one the modules lock their rows in: the commitment, then the
-- movement, then the share. All four are kept from reads as well as from writes,
-- and at once: a key that changes below takes that lock on the table it points at
-- too, and asking for more on a table already held would fail a gesture that has
-- read it and is about to write it.
do $$
declare started timestamptz; left_ms integer; name text;
begin
  for attempt in 1..60 loop
    begin
      started := clock_timestamp();
      foreach name in array array['commitments.commitment','ledger.movement',
                                  'public.advance_share','public.advance_share_installment'] loop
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
  raise exception 'could not lock the tables of the shares: nothing was changed, run the deployment again';
end $$;

create schema recoveries;

alter table public.advance_share set schema recoveries;
alter table public.advance_share_installment set schema recoveries;

-- The share an income pays back, and the commitment an income was received for. An
-- income has one of each at most, and only one of the two: the module sees to the
-- second. They take the place of refunds_share_id and reserves_commitment_id on
-- ledger.movement, so that the ledger no longer has to know what a share or a
-- commitment is.
--
-- Those columns are still written beside them, for what packages/core still reads
-- and for the image in service, which knows nothing else. A link that image
-- writes, changes or takes away is therefore missing, different or left over here
-- until the next one starts and brings these tables back in line.
--
-- Three keys take a link away with what it points at, for that image alone, which
-- knows neither table: it deletes an income, and it drops a share once it has
-- emptied the column of the incomes that paid it back. The module takes a link
-- away itself. These cascades become refusals in the migration that removes the two
-- columns, after step 8. A commitment with money received for it is not deleted:
-- it is cancelled.
create table recoveries.refund (
  movement_id uuid primary key references ledger.movement(id) on delete cascade,
  share_id uuid not null references recoveries.advance_share(id) on delete cascade
);
create index refund_share on recoveries.refund (share_id);

create table recoveries.reserve_funding (
  movement_id uuid primary key references ledger.movement(id) on delete cascade,
  commitment_id uuid not null references commitments.commitment(id)
);
create index reserve_funding_commitment on recoveries.reserve_funding (commitment_id);

insert into recoveries.refund (movement_id, share_id)
select id, refunds_share_id from ledger.movement where refunds_share_id is not null;

insert into recoveries.reserve_funding (movement_id, commitment_id)
select id, reserves_commitment_id from ledger.movement where reserves_commitment_id is not null;

-- Reconciliation. The first gap undoes the whole migration, and the message
-- names rows by their identifiers alone: it ends in the public log of a deployment.
--
-- More paid back than owed, or more owed than spent, is no gap: both may have been
-- recorded, and stay readable and correctable.
do $$
declare gaps text;
begin
  select string_agg(gap, '; ' order by gap) into gaps
  from (
    select format('user %s: movement %s and its refund differ', m.user_id, m.id) as gap
    from ledger.movement m
    left join recoveries.refund r on r.movement_id = m.id
    where m.refunds_share_id is distinct from r.share_id
    union all
    select format('user %s: movement %s and its reserve funding differ', m.user_id, m.id)
    from ledger.movement m
    left join recoveries.reserve_funding f on f.movement_id = m.id
    where m.reserves_commitment_id is distinct from f.commitment_id
    union all
    select format('user %s: movement %s pays back share %s of someone else', m.user_id, m.id, s.id)
    from recoveries.refund r
    join ledger.movement m on m.id = r.movement_id
    join recoveries.advance_share s on s.id = r.share_id
    where m.user_id <> s.user_id
    union all
    select format('user %s: movement %s was received for commitment %s of someone else', m.user_id, m.id, c.id)
    from recoveries.reserve_funding f
    join ledger.movement m on m.id = f.movement_id
    join commitments.commitment c on c.id = f.commitment_id
    where m.user_id <> c.user_id
    union all
    select format('user %s: movement %s pays back share %s and was received for commitment %s',
                  m.user_id, m.id, r.share_id, f.commitment_id)
    from recoveries.refund r
    join recoveries.reserve_funding f on f.movement_id = r.movement_id
    join ledger.movement m on m.id = r.movement_id
    limit 20
  ) found;
  if gaps is not null then
    raise exception 'reconciliation_gap: %', gaps;
  end if;
end $$;

-- An expense or a commitment is not deleted under the shares owed on it. The
-- module drops the shares of an expense first, and refuses when something came
-- back on them; the image in service drops them first too. A commitment is
-- cancelled, never deleted.
alter table recoveries.advance_share
  drop constraint advance_share_movement_id_fkey,
  drop constraint advance_share_commitment_id_fkey,
  add constraint advance_share_movement_id_fkey
    foreign key (movement_id) references ledger.movement(id),
  add constraint advance_share_commitment_id_fkey
    foreign key (commitment_id) references commitments.commitment(id);

-- A share is not dropped while the column of an income still names it. That is
-- checked when the transaction ends: the module drops the share, which its table
-- of the refunds follows, and the column is emptied after it in the same gesture.
-- The key goes with the column, after step 8.
alter table ledger.movement
  alter constraint movement_refunds_share_id_fkey deferrable initially deferred;

-- What a share and its plan may hold is a rule, and rules live in the module
-- (packages/recoveries/src): a share is owed on an expense or on a commitment, one
-- of each occurrence exists on a commitment alone and is never written off, and
-- the lines of a plan are numbered from one. The database keeps the structure: a
-- person owes once on the same thing, and a plan goes with its share.
--
-- Two stay for now, listed under `schemaLogic` in architecture/legacy.json: the
-- image in service relies on the database alone to refuse an amount that rounds to
-- zero, owed or planned. They go in the migration of step 6, with the views.
alter table recoveries.advance_share
  drop constraint advance_share_one_object,
  drop constraint advance_share_occurrence_on_commitment;
alter table recoveries.advance_share_installment
  drop constraint advance_share_installment_position_check;
