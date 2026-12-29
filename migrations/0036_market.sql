-- The quoted things, their prices and their exchange rates move to the schema
-- of their module (issue #192).
--
-- `market` is public data, owned by nobody and shared by everyone: what can be
-- held, what it was worth on a day, and what a currency was worth in euros. The
-- three tables keep their names for as long as a query of packages/core names
-- them without a schema: the search_path of the connection finds them here.
--
-- Their rows are not copied, they move with the tables, and the instrument an
-- asset points at stays the same one.

create schema market;

alter table instrument set schema market;
alter table instrument_price set schema market;
alter table instrument_quote set schema market;

-- Which kinds and which sources exist, and that a price is never negative, are
-- rules, and rules live in the module (packages/market/src). The database keeps
-- the structure.
alter table market.instrument
  drop constraint instrument_kind_check,
  drop constraint instrument_price_source_check;
alter table market.instrument_price
  drop constraint instrument_price_price_check;
alter table market.instrument_quote
  drop constraint instrument_quote_price_check;
