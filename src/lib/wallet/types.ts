import type { CanonicalIntentPayload } from "@intent-swap/domain";
import type { LoopHoldingView } from "../loop-holdings";

export type WalletKind = "dev" | "loop";

export type WalletStatus = "disconnected" | "connecting" | "connected";

/**
 * Outcome of linking the connected Loop party to the Helvex account
 * (POST /v1/auth/link-loop-wallet). Separate from `status`: the SDK can be
 * connected while the link failed (e.g. email mismatch), which blocks
 * withdrawals — the UI must be able to show that state.
 */
export type WalletLinkState = "unlinked" | "linking" | "linked" | "link_failed";

export interface ConnectedWallet {
  kind: WalletKind;
  partyId: string;
  email?: string;
}

export interface WalletContextValue {
  kind: WalletKind;
  status: WalletStatus;
  wallet: ConnectedWallet | null;
  error: string | null;
  linkMessage: string | null;
  linkState: WalletLinkState;
  connect: () => Promise<void>;
  disconnect: () => void;
  signIntent: (payload: CanonicalIntentPayload) => Promise<string>;
  /** Loop signature over the intent, including when session mode is the Helvex default. */
  signLoopIntent: (payload: CanonicalIntentPayload) => Promise<string>;
  /** Loop submits a lock or allocation. Helvex does not act as this party. */
  submitLoopTransaction: (input: {
    commands: unknown[];
    disclosedContracts?: unknown[];
    actAs?: string[];
  }) => Promise<{ updateId: string; contractId: string }>;
  /** Transfer from the connected Loop wallet (deposit into the app party). */
  transfer: (input: WalletTransferInput) => Promise<void>;
  /** Unlocked holdings on the connected Loop party. */
  readLoopHoldings: () => Promise<LoopHoldingView[]>;
}

export type LoopNetwork = "local" | "devnet" | "testnet" | "mainnet";

/** Instrument selector understood by the Loop SDK transfer call. */
export interface LoopInstrumentSpec {
  instrument_admin?: string;
  instrument_id: string;
}

/**
 * Loop provider surface used by Intent Swap (deposit model). Method signatures
 * mirror the Loop SDK `Provider` so the connected provider is assignable; only
 * the members the app actually uses are declared.
 */
export interface LoopProvider {
  party_id: string;
  email?: string;
  signMessage(message: string): Promise<unknown>;
  /** Unlocked and locked coin totals for the connected Loop party. */
  getHolding?(): Promise<unknown>;
  transfer?(
    recipient: string,
    amount: string | number,
    instrument?: LoopInstrumentSpec,
    options?: unknown,
  ): Promise<unknown>;
  submitAndWaitForTransaction?(payload: {
    commands: unknown[];
    disclosedContracts?: unknown[];
    actAs?: string[];
  }): Promise<unknown>;
}

export interface WalletTransferInput {
  to: string;
  amount: string;
  /** UI symbol (CC/CBTC/USDCX) — used only when `loopInstrument` is omitted. */
  instrumentId?: string;
  /** Preferred: ledger instrument selector from `/v1/deposits/prepare`. */
  loopInstrument?: LoopInstrumentSpec;
}
