-- The preferences move to the schema of their module, and gain a time zone (issue #192).
--
-- `identity` is what a person settles about themselves, once. The table keeps
-- its name for as long as a query of packages/core names it without a schema:
-- the search_path of the connection finds it here.
--
-- Its rows are not copied, they move with the table: no preference is lost.

create schema identity;

alter table user_preference set schema identity;

-- Which values a preference takes is a rule, and rules live in the module
-- (packages/identity/src/vocabulary.ts). The database keeps the structure.
alter table identity.user_preference
  drop constraint user_preference_reading_check,
  drop constraint user_preference_ranking_view_check,
  drop constraint user_preference_language_check;

-- The IANA name of the time zone a person lives in, which says what day it is
-- for them. It dates nothing by itself: a declared date never moves with it.
--
-- Null is a value of its own: the person has not chosen, and follows the time
-- zone of the instance. Writing that one here would freeze it, and they would
-- no longer follow the instance when its setting changes.
alter table identity.user_preference
  add column time_zone text;
