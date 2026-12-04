-- 0049_captured_bills.sql
-- Captured bills (BNK-5). A bill read from an inbox or an upload is a draft
-- whose header carries what it was made from (the message, the model, the
-- amounts and bank details as read, and the checks a person cleared), inside
-- its versions, which never change. Its payment hold is the document's
-- onHold flag. What changes in the database is the accuracy count: what a
-- capture read is judged at approval like any suggestion, under the source
-- "capture", and so are the header fields it read, counted as line 0.
--
-- No function.

begin;

alter table suggestion_outcome
  drop constraint suggestion_outcome_source_check,
  add constraint suggestion_outcome_source_check
    check (source in ('item', 'party', 'account', 'user', 'history', 'ai', 'rule', 'template', 'capture')),
  drop constraint suggestion_outcome_field_check,
  add constraint suggestion_outcome_field_check
    check (field in ('accountId', 'description', 'unitPrice', 'taxCode') or field like 'dimensions.%'
           or field in ('header.partyId', 'header.reference', 'header.documentDate', 'header.dueDate', 'header.currency')),
  -- A header field is line 0; a line's field is on a line.
  drop constraint suggestion_outcome_line_no_check,
  add constraint suggestion_outcome_line_no_check check (line_no >= 0 and (line_no = 0) = (field like 'header.%')),
  -- What a capture read names the model that read it, as an AI suggestion does.
  drop constraint suggestion_outcome_named,
  add constraint suggestion_outcome_named check (
    (source not in ('ai', 'capture') or model_version is not null)
    and (source <> 'rule' or rule_id is not null) and (source <> 'template' or template_id is not null));

commit;
