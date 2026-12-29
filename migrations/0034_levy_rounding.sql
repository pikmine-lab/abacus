-- How a rule's collector rounds (issue #212).
--
-- A provision is compared with what was really paid, so a rule has to be
-- computed the way its collector computes it: 'unit' rounds the base, then the
-- amount, to the whole unit of currency, the half going away from zero; 'cent'
-- keeps both to the cent. Like every parameter of a rule it is the row's own,
-- never read from the activity's jurisdiction.

alter table levy add column rounding text not null default 'cent' check (rounding in ('cent', 'unit'));

-- French collectors round to the euro (CSS L133-10, CGI 1649 undecies). The
-- rules already copied from the French models were written before the column.
-- The jurisdiction is free text, hence the spellings.
update levy set rounding = 'unit'
from activity
where activity.id = levy.activity_id and lower(trim(activity.jurisdiction)) in ('france', 'fr');
