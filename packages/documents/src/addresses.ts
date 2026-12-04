// Addresses on documents (DOC-25). A document carries its own copy of each
// address, so a later change to the party never changes a saved version.
//
//   Sales documents     bill-to and ship-to start from the customer's billing
//                       address and default shipping address.
//   Purchase documents  the supplier's address starts from the supplier's
//                       billing address. Bill-to and ship-to are ours (where
//                       the bill is addressed and where the goods arrive), so
//                       they are typed and never taken from the supplier.
//   Expense claims, spend and receive money, transfers: no addresses.
//
// A document keeps the addresses it has until a person changes them
// (review of #66). A save names an address in one of four ways: type it,
// choose one of the customer's shipping addresses, say null for none, or ask
// for the party's address as it is now (resetAddresses). A save that names
// nothing keeps what the last version has, including a chosen address and a
// deliberate none. Only an address never set takes the party's default, and
// only on a document that was never issued: once a document has a number,
// nothing is added to it unasked, through a correction or after unapprove.
// A change of party takes the new party's addresses; ours (a purchase
// document's bill-to and ship-to) stay.
//
// The ship-to is stored so it can drive destination sales-tax sourcing once
// tax jurisdictions exist; nothing here works out tax.

import {
  billingAddressOf, checkPostalAddress, defaultShippingAddressOf, postalOf, rowId,
  type Id, type Party, type PostalAddress,
} from "@flexy/ledger";
import type { DocumentError, DocumentHeader, DocumentVersion, FieldSource, SaveDraftRequest } from "./model";

export const ADDRESS_FIELDS = ["billTo", "shipTo", "supplierAddress"] as const;
export type AddressField = (typeof ADDRESS_FIELDS)[number];

/** What a save may say about addresses. Leaving a field out keeps what the document has. */
export interface AddressInputs {
  /** An address as typed, or null for none. */
  billTo?: PostalAddress | null | undefined;
  shipTo?: PostalAddress | null | undefined;
  supplierAddress?: PostalAddress | null | undefined;
  /**
   * One of the customer's shipping addresses, copied onto the document as the
   * ship-to. Null or "" means nothing was chosen, the same as leaving it out
   * (an empty picker); to have no ship-to, send `shipTo: null`.
   */
  shipToAddressId?: Id | null | undefined;
  /** Take these from the party as it is now, replacing what the document has. */
  resetAddresses?: readonly AddressField[] | undefined;
}

/** The document's last saved version, and whether the document has ever been issued (has a number). */
export interface PriorVersion {
  version: DocumentVersion;
  issued: boolean;
}

export type ResolvedAddresses = Pick<DocumentHeader, AddressField | "shipToAddressId" | "sources">;

/** Which address fields a document type has, and whether each starts from the party. */
function fieldsFor(req: Pick<SaveDraftRequest, "kind" | "direction">): Partial<Record<AddressField, "party" | "entered">> {
  if (req.kind === "cash" || req.kind === "transfer" || req.kind === "expense_claim") return {};
  return req.direction === "sales"
    ? { billTo: "party", shipTo: "party" }
    : { billTo: "entered", shipTo: "entered", supplierAddress: "party" };
}

/** The addresses a new version carries. `prior` is the version being saved over, if any. */
export function resolveAddresses(
  party: Party | undefined, req: SaveDraftRequest, prior: PriorVersion | undefined, fail: (e: DocumentError) => void,
): ResolvedAddresses {
  const h: AddressInputs = req.header;
  const allowed = fieldsFor(req);
  const out: { -readonly [K in AddressField]?: PostalAddress | null } & { shipToAddressId?: Id } = {};
  const sources: Record<string, FieldSource> = {};
  const before = prior?.version.header;
  const sameParty = before !== undefined && before.partyId === req.header.partyId;
  const fromParty = (field: AddressField) => {
    const a = !party ? undefined : field === "shipTo" ? defaultShippingAddressOf(party) : billingAddressOf(party);
    if (a) { out[field] = postalOf(a); sources[field] = "party"; }
  };
  const resets: readonly unknown[] = Array.isArray(h.resetAddresses) ? h.resetAddresses : [];
  for (const r of resets) {
    if (!ADDRESS_FIELDS.includes(r as AddressField)) fail({ code: "ADDRESS_INVALID", message: "Addresses to reset are billTo, shipTo or supplierAddress", field: "resetAddresses" });
  }

  for (const field of ADDRESS_FIELDS) {
    const entered = h[field];
    // An empty picker chose nothing.
    const pickId = field === "shipTo" && h.shipToAddressId !== null && h.shipToAddressId !== "" ? h.shipToAddressId : undefined;
    const reset = resets.includes(field);
    if (!allowed[field]) {
      if (entered || pickId !== undefined || reset) {
        fail({ code: "ADDRESS_NOT_APPLICABLE", message: `This document has no ${label(field)}`, field: entered ? field : pickId !== undefined ? "shipToAddressId" : "resetAddresses" });
      }
      continue;
    }
    if (Number(pickId !== undefined) + Number(entered !== undefined) + Number(reset) > 1) {
      fail({ code: "ADDRESS_INVALID", message: `Say one thing about the ${label(field)}: choose it, type it, or take the party's`, field: pickId !== undefined ? "shipToAddressId" : field });
      continue;
    }
    if (pickId !== undefined) {
      if (allowed[field] !== "party") {
        fail({ code: "ADDRESS_NOT_APPLICABLE", message: "A purchase document's ship-to is where we receive; type it", field: "shipToAddressId" });
        continue;
      }
      const wanted = rowId(pickId);
      const chosen = wanted ? party?.addresses?.find((a) => a.id === wanted && a.kind === "shipping") : undefined;
      if (!chosen) { fail({ code: "ADDRESS_UNKNOWN", message: "That isn't one of this customer's shipping addresses", field: "shipToAddressId" }); continue; }
      out[field] = postalOf(chosen);
      out.shipToAddressId = chosen.id;
      sources[field] = "party";
    } else if (entered === null) {
      // Deliberately none, and it stays none until someone says otherwise.
      out[field] = null;
    } else if (entered !== undefined) {
      const checked = checkPostalAddress(entered, field);
      for (const e of checked.errors) fail({ code: e.code, message: e.message, field: e.field });
      if (checked.address) { out[field] = checked.address; sources[field] = "entered"; }
    } else if (reset) {
      if (allowed[field] === "party") fromParty(field);
    } else if (before && (sameParty || allowed[field] === "entered")) {
      // Nothing said: the document keeps what it has.
      const kept = before[field];
      if (kept !== undefined) {
        out[field] = kept;
        if (kept) sources[field] = before.sources?.[field] ?? "entered";
        if (field === "shipTo" && kept && before.shipToAddressId) out.shipToAddressId = before.shipToAddressId;
      } else if (!prior.issued && allowed[field] === "party") {
        fromParty(field);
      }
    } else if (allowed[field] === "party") {
      fromParty(field);
    }
  }
  return Object.keys(sources).length ? { ...out, sources } : out;
}

function label(field: AddressField): string {
  return field === "billTo" ? "bill-to address" : field === "shipTo" ? "ship-to address" : "supplier address";
}
