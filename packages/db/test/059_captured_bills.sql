-- What 0059 lets the accuracy count hold (BNK-5, AI-1): what a capture read,
-- under the source "capture" with the model that read it, and a captured
-- header's fields as line 0. As flexy_app; uses the rows 058 left. Each
-- attempt must fail with the error named beside it, and the rest must go in.

set role flexy_app;
select set_config('app.org_id', '00000000-0000-0000-0000-0000000058a1', false);

do $$
declare
  o text := 'insert into suggestion_outcome (org_id, suggestion_id, document_id, entity_id, kind, direction, approval_key, approval_hash, event_count, version, line_no, field, source, model_version, suggested, approved, outcome, recorded_at) values (''00000000-0000-0000-0000-0000000058a1'', gen_random_uuid(), ''00000000-0000-0000-0000-0000000058aa'', ''00000000-0000-0000-0000-0000000058e1'', ''invoice'', ''purchase'', ''doc:x:0:approve'', repeat(''c'', 64), 0, 1, %s, %L, %L, %L, ''x'', ''x'', ''kept'', now())';
  attempt record;
  got text;
begin
  -- These go in.
  execute format(o, 0, 'header.reference', 'capture', 'reader-1');
  execute format(o, 0, 'header.documentDate', 'capture', 'reader-1');
  execute format(o, 1, 'unitPrice', 'capture', 'reader-1');
  for attempt in
    select * from (values
      ('a capture naming no model', format(o, 1, 'unitPrice', 'capture', null), '23514'),
      ('a header field on a line', format(o, 1, 'header.reference', 'capture', 'reader-1'), '23514'),
      ('a line field as line 0', format(o, 0, 'unitPrice', 'capture', 'reader-1'), '23514'),
      ('a header field no capture reads', format(o, 0, 'header.memo', 'capture', 'reader-1'), '23514'),
      ('a negative line', format(o, -1, 'unitPrice', 'capture', 'reader-1'), '23514')
    ) as t(what, sql, state)
  loop
    got := null;
    begin
      execute attempt.sql;
    exception when others then
      got := sqlstate;
    end;
    if got is distinct from attempt.state then
      raise exception 'FAILED: % gave %, expected %', attempt.what, coalesce(got, 'no error'), attempt.state;
    end if;
  end loop;
end;
$$;
reset role;

\echo 'captured bills: outcome checks hold'
