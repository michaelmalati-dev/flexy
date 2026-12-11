-- Change request B3 and B4 slice 0: dismissing a suggestion card.
--
--   desk_card_dismissal  one row per person and card they dismissed. A card is
--                        worked out on read from data Desk already has; its
--                        key names the card and what it is about (such as
--                        "duplicate-bill:<bill id>"), and its fingerprint is a
--                        hash of the data behind it. The card stays hidden for
--                        that person while the fingerprint is the same, and
--                        comes back once the data behind it changes (B3 rule 4).
--                        Dismissing again replaces the row.
--
-- Team only: cards are the team's, so the restrictive app.desk_scope policy
-- shows a client session nothing and lets it write nothing.

begin;

create table desk_card_dismissal (
  org_id        uuid not null references organization(id),
  user_id       uuid not null,
  card_key      text not null check (card_key ~ '^[a-z0-9][a-z0-9:._-]{0,119}$'),
  fingerprint   text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  dismissed_at  timestamptz not null default now(),
  primary key (org_id, user_id, card_key),
  foreign key (user_id, org_id) references desk_user (id, org_id)
);

grant select, insert, update on desk_card_dismissal to flexy_app;
alter table desk_card_dismissal enable row level security;
create policy org_isolation on desk_card_dismissal to flexy_app
  using (org_id = current_setting('app.org_id', true)::uuid)
  with check (org_id = current_setting('app.org_id', true)::uuid);
create policy desk_scope on desk_card_dismissal as restrictive to flexy_app
  using (current_setting('app.desk_scope', true) = 'staff')
  with check (current_setting('app.desk_scope', true) = 'staff');

commit;
