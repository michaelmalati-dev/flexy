-- B4 slice 1 (Time): what internal time was spent on.
--
-- The Time screen's grid and "Where the hours went" split the week into
-- product work (time on a work item), support (time on a ticket), meetings,
-- admin and other internal time, as the canvas draws them (Michael, Dec 11,
-- decision 4). Meetings and admin are kept on the entry: internal_kind. Only
-- internal time has one, so an entry tied to a customer, a work item or a
-- ticket never carries it. The running timer carries it too, so a stopped
-- timer logs it.
--
-- The lock on submitted and approved weeks (0047) covers the new column as it
-- covers every other: an entry in a locked week takes no change at all.

begin;

alter table desk_time_entry
  add column internal_kind text check (internal_kind in ('meetings', 'admin')),
  add constraint desk_time_entry_internal_kind_alone
    check (internal_kind is null or (party_id is null and work_item_id is null and ticket_id is null));

alter table desk_timer
  add column internal_kind text check (internal_kind in ('meetings', 'admin')),
  add constraint desk_timer_internal_kind_alone
    check (internal_kind is null or (party_id is null and work_item_id is null and ticket_id is null));

-- Desk changes an entry's columns one by one (0047); this is one more of them.
grant update (internal_kind) on desk_time_entry to flexy_app;

commit;
