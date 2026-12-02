"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { CanonicalIntentPayload } from "@intent-swap/domain";
import { loopLinkChallenge } from "@intent-swap/domain";
import { linkLoopWallet, fetchWalletProfile } from "../api";
import {
  autoConnectLoopWallet,
  connectLoopWallet,
  disconnectLoopWallet,
  emailFromProvider,
  initLoopWallet,
  partyFromProvider,
  signWithLoop,
  transferWithLoop,
} from "./loop-client";
import { parseLoopHoldings } from "../loop-holdings";
import { isDemoMode } from "../demo-mode";
import { isLoopWalletEnabled, loopNetworkFromEnv, usesSessionIntentSignature } from "./config";
import { canonicalizeIntentPayload } from "../signing";
import { signIntentPayload } from "./sign-intent";

function findLedgerIds(value: unknown): { updateId?: string; contractId?: string } {
  const found: { updateId?: string; contractId?: string } = {};
  const walk = (node: unknown, depth: number) => {
    if (depth > 6 || !node || typeof node !== "object") return;
    if (found.updateId && found.contractId) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    if (!found.updateId && typeof record.updateId === "string") found.updateId = record.updateId;
    if (!found.contractId && typeof record.contractId === "string") found.contractId = record.contractId;
    if (!found.contractId && typeof record.swapRequestCid === "string") {
      found.contractId = record.swapRequestCid;
    }
    for (const child of Object.values(record)) walk(child, depth + 1);
  };
  walk(value, 0);
  return found;
}
import type {
  ConnectedWallet,
  LoopInstrumentSpec,
  LoopProvider,
  WalletContextValue,
  WalletKind,
  WalletLinkState,
  WalletStatus,
  WalletTransferInput,
} from "./types";

const WalletContext = createContext<WalletContextValue | null>(null);

export function WalletProvider({
  children,
  accountEmail,
}: {
  children: ReactNode;
  accountEmail?: string | null;
}) {
  const loopEnabled = isLoopWalletEnabled();
  const kind: WalletKind = loopEnabled ? "loop" : "dev";
  const [status, setStatus] = useState<WalletStatus>("disconnected");
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkMessage, setLinkMessage] = useState<string | null>(null);
  const [linkState, setLinkState] = useState<WalletLinkState>("unlinked");
  const providerRef = useRef<LoopProvider | null>(null);

  const linkAccountWallet = useCallback(
    async (provider: LoopProvider) => {
      if (!accountEmail) return;
      const loopEmail = emailFromProvider(provider)?.trim().toLowerCase();
      const partyId = partyFromProvider(provider);
      const loginEmail = accountEmail.trim().toLowerCase();
      setLinkState("linking");
      // Demo recordings often use a Helvex login that differs from the Loop
      // account email — still link the party so deposit/withdraw work on camera.
      if (!isDemoMode()) {
        if (!loopEmail) {
          setLinkState("link_failed");
          setLinkMessage(
            "Loop connected, but no email returned — link your Loop account email to your login.",
          );
          return;
        }
        if (loopEmail !== loginEmail) {
          setLinkState("link_failed");
          setError(
            `Loop wallet (${loopEmail}) does not match your login (${accountEmail}). Sign in with the same email as your Loop account.`,
          );
          return;
        }
      }
      try {
        const loopSignature = isDemoMode()
          ? undefined
          : await signWithLoop(provider, loopLinkChallenge(loginEmail, partyId));
        const linkBody = {
          email: accountEmail,
          cantonPartyId: partyId,
          loopEmail: loopEmail || loginEmail,
          loopSignature,
        };
        try {
          await linkLoopWallet(linkBody);
        } catch (err) {
          if (!(err instanceof Error) || !/password/i.test(err.message)) throw err;
          const password = window.prompt("Enter your Helvex password to link this Loop wallet.") ?? "";
          if (!password) throw new Error("Enter your password to link this wallet.");
          await linkLoopWallet({ ...linkBody, password });
        }
        setLinkState("linked");
        setLinkMessage(
          isDemoMode()
            ? "Loop wallet connected"
            : `Loop wallet linked · ${partyId}`,
        );
        setError(null);
      } catch (err) {
        setLinkState("link_failed");
        setLinkMessage(null);
        setError(
          isDemoMode()
            ? "Could not link wallet. Try Connect Wallet again."
            : err instanceof Error
              ? err.message
              : "Failed to link Loop wallet",
        );
      }
    },
    [accountEmail],
  );

  const handleAccept = useCallback(
    (provider: LoopProvider) => {
      providerRef.current = provider;
      setWallet({
        kind: "loop",
        partyId: partyFromProvider(provider),
        email: emailFromProvider(provider),
      });
      setStatus("connected");
      setError(null);
      void linkAccountWallet(provider);
    },
    [linkAccountWallet],
  );

  const handleReject = useCallback(() => {
    providerRef.current = null;
    setWallet(null);
    setStatus("disconnected");
    setError("Loop connection was rejected.");
  }, []);

  const handleAcceptRef = useRef(handleAccept);
  handleAcceptRef.current = handleAccept;
  const handleRejectRef = useRef(handleReject);
  handleRejectRef.current = handleReject;

  useEffect(() => {
    if (kind !== "loop") return;
    initLoopWallet({
      network: loopNetworkFromEnv(),
      onAccept: (provider) => handleAcceptRef.current(provider),
      onReject: () => handleRejectRef.current(),
    });
    void autoConnectLoopWallet();
  }, [kind]);

  // autoConnect can succeed before NextAuth has the email; link once both exist.
  useEffect(() => {
    const provider = providerRef.current;
    if (!accountEmail || kind !== "loop" || status !== "connected" || !provider) return;
    if (linkState !== "unlinked") return;
    void linkAccountWallet(provider);
  }, [accountEmail, kind, status, linkState, linkAccountWallet]);

  useEffect(() => {
    if (!accountEmail || kind !== "loop" || status === "connected") return;
    void fetchWalletProfile(accountEmail)
      .then((profile) => {
        if (profile.loopPartyId || profile.cantonPartyId) {
          setLinkMessage("Wallet party on file — Connect Wallet to sign.");
        }
      })
      .catch(() => {});
  }, [accountEmail, kind, status]);

  const connect = useCallback(async () => {
    if (kind !== "loop") {
      setWallet({ kind: "dev", partyId: "", email: undefined });
      setStatus("connected");
      return;
    }

    setError(null);
    setLinkMessage(null);
    setStatus("connecting");
    // Do not wipe loop_connect here. Clearing storage while the SDK still
    // holds an in-memory session made connect() open Loop without ticketId
    // ("No ticket ID provided in the connection request").
    providerRef.current = null;
    try {
      await connectLoopWallet();
    } catch (err) {
      setStatus("disconnected");
      const msg = err instanceof Error ? err.message : "Failed to connect Loop wallet";
      if (isDemoMode()) {
        setError("Allow the wallet popup, then click Connect Wallet again.");
      } else {
        setError(
          /ticket|expired|invalid|connection details/i.test(msg)
            ? `${msg} Cleared stale session — click Connect Wallet again (allow popups for localhost:3001).`
            : msg,
        );
      }
    }
  }, [kind]);

  const disconnect = useCallback(() => {
    if (kind === "loop") {
      disconnectLoopWallet();
      providerRef.current = null;
    }
    setWallet(null);
    setStatus("disconnected");
    setError(null);
    setLinkMessage(null);
    setLinkState("unlinked");
  }, [kind]);

  const signIntent = useCallback(
    async (payload: CanonicalIntentPayload) => {
      // Session/dev integrity hashes do not need Loop connected (Temple custody:
      // trade from the validator-hosted app party; Loop is deposit/withdraw only).
      if (!usesSessionIntentSignature() && kind === "loop" && !providerRef.current) {
        throw new Error("Connect your Loop wallet before submitting an intent.");
      }
      return signIntentPayload(wallet, providerRef.current, payload);
    },
    [kind, wallet],
  );

  const signLoopIntent = useCallback(
    async (payload: CanonicalIntentPayload) => {
      const provider = providerRef.current;
      if (!provider) throw new Error("Connect your Loop wallet before signing.");
      return signWithLoop(provider, canonicalizeIntentPayload(payload));
    },
    [],
  );

  const submitLoopTransaction = useCallback(
    async (input: { commands: unknown[]; disclosedContracts?: unknown[]; actAs?: string[] }) => {
      const provider = providerRef.current;
      if (!provider?.submitAndWaitForTransaction) {
        throw new Error("This Loop wallet cannot submit a transaction.");
      }
      const raw = await provider.submitAndWaitForTransaction(input);
      const found = findLedgerIds(raw);
      const updateId = found.updateId;
      const contractId = found.contractId;
      if (!updateId || !contractId) {
        throw new Error("Loop submitted the transaction but did not return a contract id.");
      }
      return { updateId, contractId };
    },
    [],
  );

  const transfer = useCallback(
    async (input: WalletTransferInput) => {
      if (kind !== "loop" || !providerRef.current) {
        throw new Error("Connect your Loop wallet before depositing.");
      }
      // Prefer prepareDeposit's ledger selector (USDCx + admin). Fallback maps
      // UI symbols so we never send "USDCX" (wrong case) to Loop.
      let instrument: LoopInstrumentSpec | undefined = input.loopInstrument;
      if (!instrument) {
        const sym = (input.instrumentId ?? "CC").toUpperCase();
        if (sym === "CC") instrument = { instrument_id: "Amulet" };
        else if (sym === "USDCX") instrument = { instrument_id: "USDCx" };
        else instrument = { instrument_id: sym };
      }
      await transferWithLoop(providerRef.current, {
        receiver: input.to,
        amount: input.amount,
        instrument,
      });
    },
    [kind],
  );

  const readLoopHoldings = useCallback(async () => {
    const provider = providerRef.current;
    if (kind !== "loop" || !provider) {
      throw new Error("Connect your Loop wallet before reading its balance.");
    }
    if (typeof provider.getHolding !== "function") {
      throw new Error("This Loop wallet cannot report a balance.");
    }
    return parseLoopHoldings(await provider.getHolding());
  }, [kind]);

  const value = useMemo<WalletContextValue>(
    () => ({
      kind,
      status,
      wallet,
      error,
      linkMessage,
      linkState,
      connect,
      disconnect,
      signIntent,
      signLoopIntent,
      submitLoopTransaction,
      transfer,
      readLoopHoldings,
    }),
    [
      kind,
      status,
      wallet,
      error,
      linkMessage,
      linkState,
      connect,
      disconnect,
      signIntent,
      signLoopIntent,
      submitLoopTransaction,
      transfer,
      readLoopHoldings,
    ],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletContextValue {
  const ctx = useContext(WalletContext);
  if (!ctx) {
    throw new Error("useWallet must be used within WalletProvider");
  }
  return ctx;
}
