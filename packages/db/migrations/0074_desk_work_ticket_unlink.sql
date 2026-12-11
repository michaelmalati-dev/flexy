-- B4 slice 3 (Ticket): undoing "Escalate to dev".
--
-- "Escalate to dev" on a ticket adds a work item linked to it (0046's
-- ticket_id). The canvas's Undo takes the link away again: the item stays in
-- the backlog, and its history says who unlinked which ticket. A work event of
-- kind 'ticket' records that, from the ticket's HELP-n to nothing.

begin;

alter table desk_work_event drop constraint desk_work_event_kind_check;
alter table desk_work_event add constraint desk_work_event_kind_check
  check (kind in ('status', 'priority', 'assignee', 'sprint', 'ticket'));

commit;
