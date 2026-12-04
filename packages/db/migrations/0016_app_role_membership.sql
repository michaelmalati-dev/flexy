-- The role that runs the migrations (and owns the tables) can switch to
-- flexy_app (#22 review). The stores begin every transaction with
-- SET LOCAL ROLE flexy_app. On Neon and Supabase the owner is not a
-- superuser, and on Postgres 16 creating a role doesn't make its creator a
-- member with the SET option, so without this every store call would fail
-- with "permission denied to set role". Re-running it is a harmless notice.
--
-- In production the API should log in as its own role that owns nothing and
-- is only a member of flexy_app (see docs/database-roles.md); this grant is
-- what lets the owner connection used today, and in tests, do the same.

begin;

grant flexy_app to current_user;

commit;
