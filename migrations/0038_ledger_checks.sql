-- The last four CHECK constraints of the ledger go: an amount above zero, on
-- either side of a conversion, a behavior and a debit mode that exist. Each is
-- a rule of packages/ledger, refused there with a code before anything is
-- written, and nothing else writes these columns.

-- Every lock is taken before anything changes, by short attempts that let go of
-- them all, as in 0037 and in the same order: a page may hold one of these
-- tables while it waits for another, and Postgres would fail one of the two.
do $$
declare started timestamptz; left_ms integer; name text;
begin
  for attempt in 1..60 loop
    begin
      started := clock_timestamp();
      foreach name in array array['account','movement','card'] loop
        left_ms := 800 - (extract(epoch from clock_timestamp() - started) * 1000)::integer;
        if left_ms < 1 then raise lock_not_available; end if;
        perform set_config('lock_timeout', left_ms || 'ms', true);
        execute format('lock table ledger.%I in access exclusive mode', name);
      end loop;
      perform set_config('lock_timeout', '0', true);
      return;
    exception when lock_not_available then
      perform pg_sleep(0.05 + random() * 0.1);
    end;
  end loop;
  raise exception 'could not lock the ledger tables: nothing was changed, run the deployment again';
end $$;

alter table ledger.account
  drop constraint account_behavior_check;
alter table ledger.movement
  drop constraint movement_amount_check,
  drop constraint movement_original_amount_check;
alter table ledger.card
  drop constraint card_debit_mode_check;
