// A party's bank details for screens and payment runs (CTL-7). Changes go
// through the command engine as audited commands; this service names them,
// keys them, and reads what they left. Reads for display mask account
// numbers. Only `forPaymentFile` returns them in full, and never while the
// party is on payment hold.

import {
  bankDetailsAt, maskPaymentDetails, paymentHoldOf,
  type BankDetailsVersion, type CommandEngine, type CommandError, type Id, type LedgerSetup, type PaymentDetails, type PaymentHold, type PhoneOnFile,
  type SecondFactor,
} from "@flexy/ledger";
import { derivedUuid } from "./ids";

export interface ProposeBankDetails {
  key: string;
  principalId: Id;
  partyId: Id;
  details: PaymentDetails;
  reason?: string | undefined;
  /** The captured document whose bank details differ from the party's record (BNK-5). */
  documentId?: Id | undefined;
}

export interface ApproveBankDetails {
  key: string;
  principalId: Id;
  requestId: Id;
  /** Who called the party back, when (an ISO timestamp), and on which number it had on file when the change was asked. */
  callBack: { calledBy: Id; calledAt: string; phone: string };
  /** The second factor the approver used, such as Face ID on mobile (DOC-9). */
  secondFactor?: SecondFactor | undefined;
  reason?: string | undefined;
}

export interface RejectBankDetails {
  key: string;
  principalId: Id;
  requestId: Id;
  reason: string;
}

export type BankDetailsResult =
  | { status: "done"; requestId: Id; replay: boolean }
  | { status: "refused"; errors: CommandError[] };

/** What a screen shows of a party's payment details. Account numbers are masked. */
export interface BankDetailsView {
  partyId: Id;
  /** The version in effect now. */
  current?: { version: number; effectiveFrom: string; details: PaymentDetails; proposedBy: Id; approvedBy: Id } | undefined;
  /** A change waiting for a decision: while it waits, the party is on payment hold. */
  waiting?: {
    requestId: Id; proposedBy: Id; proposedAt: string; details: PaymentDetails; reason?: string | undefined; documentId?: Id | undefined;
    /** The numbers the party had on file when it was asked: the call-back goes to one of these. */
    phonesOnFile: readonly PhoneOnFile[];
  } | undefined;
  hold?: PaymentHold | undefined;
  /** Every version, oldest first. */
  history: { version: number; effectiveFrom: string; details: PaymentDetails }[];
}

export type PaymentFileDetails =
  | { status: "ready"; version: BankDetailsVersion }
  | { status: "held"; hold: PaymentHold }
  | { status: "none" };

export class BankDetailsService {
  constructor(private readonly store: { setup(): Promise<LedgerSetup> }, private readonly commands: CommandEngine) {}

  /**
   * Asks for a change. The party is on payment hold from now until a person
   * decides it. The request's ID comes from the key, so a retry names the
   * same request.
   */
  async propose(req: ProposeBankDetails): Promise<BankDetailsResult> {
    const requestId = derivedUuid(`bank-details:${req.principalId}:${req.key}`);
    const r = await this.commands.execute({
      key: req.key, principalId: req.principalId,
      command: { type: "bankDetails.propose", requestId, partyId: req.partyId, details: req.details, reason: req.reason, documentId: req.documentId },
    });
    return r.status === "done" ? { status: "done", requestId, replay: r.replay } : r;
  }

  /** Approves a change: a different person, after a call-back to a number on file before it was asked. */
  async approve(req: ApproveBankDetails): Promise<BankDetailsResult> {
    const r = await this.commands.execute({
      key: req.key, principalId: req.principalId,
      command: { type: "bankDetails.decide", requestId: req.requestId, decision: "approve", callBack: req.callBack, secondFactor: req.secondFactor, reason: req.reason },
    });
    return r.status === "done" ? { status: "done", requestId: req.requestId, replay: r.replay } : r;
  }

  /** Rejects a change, saying why. The details on record stay; the hold lifts. */
  async reject(req: RejectBankDetails): Promise<BankDetailsResult> {
    const r = await this.commands.execute({
      key: req.key, principalId: req.principalId,
      command: { type: "bankDetails.decide", requestId: req.requestId, decision: "reject", reason: req.reason },
    });
    return r.status === "done" ? { status: "done", requestId: req.requestId, replay: r.replay } : r;
  }

  /** Whether the party is on payment hold, and why. A payment run calls this before it pays anyone. */
  async paymentHold(partyId: Id): Promise<PaymentHold | undefined> {
    return paymentHoldOf(await this.store.setup(), partyId);
  }

  /** The party's payment details for a screen, masked. */
  async view(partyId: Id): Promise<BankDetailsView> {
    const s = await this.store.setup();
    const { versions, requests } = s.bankDetails(partyId);
    const current = bankDetailsAt(s, partyId);
    const waiting = requests.find((r) => r.state === "waiting");
    return {
      partyId,
      current: current && {
        version: current.version, effectiveFrom: current.effectiveFrom, details: maskPaymentDetails(current.details),
        proposedBy: current.proposedBy, approvedBy: current.approvedBy,
      },
      waiting: waiting && {
        requestId: waiting.id, proposedBy: waiting.proposedBy, proposedAt: waiting.proposedAt, details: maskPaymentDetails(waiting.details),
        reason: waiting.reason, documentId: waiting.documentId, phonesOnFile: waiting.phonesOnFile,
      },
      hold: paymentHoldOf(s, partyId),
      history: versions.map((v) => ({ version: v.version, effectiveFrom: v.effectiveFrom, details: maskPaymentDetails(v.details) })),
    };
  }

  /**
   * The details a payment file pays into, in full. Not for screens. While a
   * change waits, the party is held and nothing is returned to pay into.
   */
  async forPaymentFile(partyId: Id): Promise<PaymentFileDetails> {
    const s = await this.store.setup();
    const hold = paymentHoldOf(s, partyId);
    if (hold) return { status: "held", hold };
    const version = bankDetailsAt(s, partyId);
    return version ? { status: "ready", version } : { status: "none" };
  }
}
