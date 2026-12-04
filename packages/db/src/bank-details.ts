// A party's payment details on Postgres (CTL-7; migration 0047). Requests and
// versions are setup: loaded with it, under the commit's locks, and written by
// the commands that change them, on the commit's own connection.

import type { BankDetailsChange, BankDetailsRequest, BankDetailsVersion, InMemoryLedgerStore } from "@flexy/ledger";
import type { SqlClient } from "./pg-store";

type Row = Record<string, unknown>;
const str = (v: unknown): string => String(v);
const json = <T>(v: unknown): T => JSON.parse(str(v)) as T;
/** A timestamp as both stores keep it: UTC, to the millisecond. */
const at = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Loads every request, oldest first, and every version, in order, into the setup snapshot. */
export async function loadBankDetails(q: (sql: string) => Promise<Row[]>, s: InMemoryLedgerStore): Promise<void> {
  const requests = new Map<string, BankDetailsRequest>();
  for (const r of await q(`select id, party_id, details::text as details, base_version, reason, document_id, proposed_by, ${at("proposed_at")} as proposed_at,
                                  phones_on_file::text as phones_on_file, state, decided_by, ${at("decided_at")} as decided_at, decision_reason,
                                  called_by, ${at("called_at")} as called_at, called_phone, called_contact_id, second_factor::text as second_factor
                             from bank_details_request where org_id = $1 order by proposed_at, id`)) {
    const request: BankDetailsRequest = {
      id: str(r.id), partyId: str(r.party_id), details: json(r.details), baseVersion: Number(r.base_version),
      ...(r.reason !== null ? { reason: str(r.reason) } : {}), ...(r.document_id !== null ? { documentId: str(r.document_id) } : {}),
      proposedBy: str(r.proposed_by), proposedAt: str(r.proposed_at), phonesOnFile: json(r.phones_on_file),
      state: r.state as BankDetailsRequest["state"],
      ...(r.decided_by !== null ? { decidedBy: str(r.decided_by), decidedAt: str(r.decided_at) } : {}),
      ...(r.decision_reason !== null ? { decisionReason: str(r.decision_reason) } : {}),
      ...(r.called_by !== null ? { callBack: { calledBy: str(r.called_by), calledAt: str(r.called_at), phone: str(r.called_phone), contactId: str(r.called_contact_id) } } : {}),
      ...(r.second_factor !== null ? { secondFactor: json(r.second_factor) } : {}),
    };
    requests.set(request.id, request);
    s.addBankDetailsRequest(request);
  }
  for (const r of await q(`select party_id, version, request_id, approved_by, ${at("effective_from")} as effective_from
                             from party_bank_details where org_id = $1 order by party_id, version`)) {
    const request = requests.get(str(r.request_id))!;
    const version: BankDetailsVersion = {
      partyId: str(r.party_id), version: Number(r.version), details: request.details, requestId: request.id,
      proposedBy: request.proposedBy, approvedBy: str(r.approved_by), effectiveFrom: str(r.effective_from),
    };
    s.addBankDetailsVersion(version);
  }
}

/**
 * Writes what a bank-detail command decided: a new request, a decision, or the version an approval makes.
 * An error comes back without the row: Postgres puts a refused row, details and all, in the error's DETAIL
 * ("Failing row contains ..."), and errors travel to logs and callers (review of #129, N3).
 */
export async function saveBankDetailsChange(c: SqlClient, orgId: string, change: BankDetailsChange): Promise<void> {
  try {
    await write(c, orgId, change);
  } catch (e) {
    throw withoutRow(e);
  }
}

/** A database error with its message, code and constraint only: never its DETAIL, its context or its cause. */
function withoutRow(e: unknown): unknown {
  if (!(e instanceof Error) || !("code" in e)) return e;
  const x = e as Error & { code?: unknown; constraint?: unknown };
  return Object.assign(new Error(x.message), { code: x.code, ...(typeof x.constraint === "string" ? { constraint: x.constraint } : {}) });
}

async function write(c: SqlClient, orgId: string, change: BankDetailsChange): Promise<void> {
  if (change.kind === "bankDetailsVersion") {
    const v = change.version;
    await c.query(
      `insert into party_bank_details (org_id, party_id, version, base_version, request_id, approved_by, effective_from)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [orgId, v.partyId, v.version, v.version - 1, v.requestId, v.approvedBy, v.effectiveFrom]);
    return;
  }
  const r = change.request;
  if (r.state === "waiting") {
    try {
      await c.query(
        `insert into bank_details_request (id, org_id, party_id, details, base_version, reason, document_id, proposed_by, proposed_at, phones_on_file, state)
         values ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::jsonb, 'waiting')`,
        [r.id, orgId, r.partyId, JSON.stringify(r.details), r.baseVersion, r.reason ?? null, r.documentId ?? null, r.proposedBy, r.proposedAt,
         JSON.stringify(r.phonesOnFile)]);
    } catch (e) {
      // The command checked this organization's requests; a request ID taken here is another organization's.
      if (e instanceof Error && "constraint" in e && e.constraint === "bank_details_request_pkey") {
        throw new Error("ID_IN_USE: that request ID belongs to another organization");
      }
      throw e;
    }
    return;
  }
  const { rowCount } = await c.query(
    `update bank_details_request
        set state = $3, decided_by = $4, decided_at = $5, decision_reason = $6,
            called_by = $7, called_at = $8, called_phone = $9, called_contact_id = $10, second_factor = $11::jsonb
      where org_id = $1 and id = $2 and state = 'waiting'`,
    [orgId, r.id, r.state, r.decidedBy ?? null, r.decidedAt ?? null, r.decisionReason ?? null,
     r.callBack?.calledBy ?? null, r.callBack?.calledAt ?? null, r.callBack?.phone ?? null, r.callBack?.contactId ?? null,
     r.secondFactor ? JSON.stringify(r.secondFactor) : null]);
  if (rowCount !== 1) throw new Error(`Bank-detail request ${r.id} isn't waiting in this organization`);
}
