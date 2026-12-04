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
// A draft that names no address takes the party's address as it is at each
// save. An approved document keeps what it was issued with: a correction that
// names no address copies the issued version's, unless the party changes.
// The ship-to is stored so it can drive destination sales-tax sourcing once
// tax jurisdictions exist; nothing here works out tax.

import {
  billingAddressOf, checkPostalAddress, defaultShippingAddressOf, postalOf,
  type Id, type Party, type PostalAddress,
} from "@flexy/ledger";
import type { DocumentError, DocumentHeader, DocumentVersion, FieldSource, SaveDraftRequest } from "./model";

export const ADDRESS_FIELDS = ["billTo", "shipTo", "supplierAddress"] as const;
export type AddressField = (typeof ADDRESS_FIELDS)[number];

/** What a save may say about addresses: an address as typed, null for none, or nothing to take the default. */
export interface AddressInputs {
  billTo?: PostalAddress | null | undefined;
  shipTo?: PostalAddress | null | undefined;
  supplierAddress?: PostalAddress | null | undefined;
  /** One of the customer's shipping addresses, copied onto the document as the ship-to. */
  shipToAddressId?: Id | undefined;
}

export type ResolvedAddresses = Pick<DocumentHeader, AddressField | "sources">;

/** Which address fields a document type has, and whether each starts from the party. */
function fieldsFor(req: Pick<SaveDraftRequest, "kind" | "direction">): Partial<Record<AddressField, "party" | "entered">> {
  if (req.kind === "cash" || req.kind === "transfer" || req.kind === "expense_claim") return {};
  return req.direction === "sales"
    ? { billTo: "party", shipTo: "party" }
    : { billTo: "entered", shipTo: "entered", supplierAddress: "party" };
}

/**
 * The addresses a new version carries. `issued` is the approved version being
 * corrected, if any.
 */
export function resolveAddresses(
  party: Party | undefined, req: SaveDraftRequest, issued: DocumentVersion | undefined, fail: (e: DocumentError) => void,
): ResolvedAddresses {
  const h: AddressInputs = req.header;
  const allowed = fieldsFor(req);
  const out: { -readonly [K in AddressField]?: PostalAddress } = {};
  const sources: Record<string, FieldSource> = {};
  const keepIssued = issued !== undefined && issued.header.partyId === req.header.partyId;
  const fromParty = (field: AddressField) => {
    const a = !party ? undefined : field === "shipTo" ? defaultShippingAddressOf(party) : billingAddressOf(party);
    return a ? postalOf(a) : undefined;
  };

  for (const field of ADDRESS_FIELDS) {
    const entered = h[field];
    const pickId = field === "shipTo" ? h.shipToAddressId : undefined;
    if (!allowed[field]) {
      if (entered || pickId) fail({ code: "ADDRESS_NOT_APPLICABLE", message: `This document has no ${label(field)}`, field: entered ? field : "shipToAddressId" });
      continue;
    }
    if (pickId !== undefined) {
      if (entered !== undefined) { fail({ code: "ADDRESS_INVALID", message: "Choose one of the customer's addresses or type one, not both", field: "shipToAddressId" }); continue; }
      const chosen = allowed[field] === "party" ? party?.addresses?.find((a) => a.id === pickId && a.kind === "shipping") : undefined;
      if (!chosen) { fail({ code: "ADDRESS_UNKNOWN", message: "That isn't one of this customer's shipping addresses", field: "shipToAddressId" }); continue; }
      out[field] = postalOf(chosen);
      sources[field] = "party";
    } else if (entered === null) {
      // Deliberately none.
    } else if (entered !== undefined) {
      const checked = checkPostalAddress(entered, field);
      for (const e of checked.errors) fail({ code: e.code, message: e.message, field: e.field });
      if (checked.address) { out[field] = checked.address; sources[field] = "entered"; }
    } else if (keepIssued) {
      const kept = issued.header[field];
      if (kept) { out[field] = kept; sources[field] = issued.header.sources?.[field] ?? "entered"; }
    } else if (allowed[field] === "party") {
      const a = fromParty(field);
      if (a) { out[field] = a; sources[field] = "party"; }
    }
  }
  return Object.keys(sources).length ? { ...out, sources } : out;
}

function label(field: AddressField): string {
  return field === "billTo" ? "bill-to address" : field === "shipTo" ? "ship-to address" : "supplier address";
}
