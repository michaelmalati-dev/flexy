-- QA round 2, Lows (money and time).
--
--   desk_books_draft.request_hash   what a draft request asked for. A retry
--       with the same request id and the same content finds the first draft;
--       the same id with different content is refused, as payments are.
--   desk_time_entry.rate_minor_per_hour   the cost rate an entry was logged
--       at, so editing its minutes reprices it from the rate, not by scaling
--       an already rounded cost.

begin;

alter table desk_books_draft add column request_hash text;
grant update (request_hash) on desk_books_draft to flexy_app;

alter table desk_time_entry add column rate_minor_per_hour integer check (rate_minor_per_hour is null or rate_minor_per_hour > 0);

commit;
