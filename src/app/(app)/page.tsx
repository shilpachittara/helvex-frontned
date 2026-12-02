"use client";

import { useSession } from "next-auth/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { canonicalizeIntentPayload } from "@intent-swap/domain";
import {
  api,
  cancelIntent,
  fetchPendingCommands,
  fetchQuote,
  fetchWalletProfile,
  partyHeaders,
  type PendingCommandView,
  type QuoteView,
} from "../../lib/api";
import { formatAmount } from "../../lib/format-amount";
import { exceedsAvailable, isValidAmount, normalizeAmount, raisedSellAmount, sellDecimals } from "../../lib/amount";
import { unlockedForSymbol } from "../../lib/loop-holdings";
import { useLoopHoldings } from "../../lib/use-loop-holdings";
import { isDemoMode } from "../../lib/demo-mode";
import { activateTradingAccount } from "../../lib/activate-account";
import { commandLabel, signOneCommand } from "../../lib/sign-pending";
import { readPartyKey, signUtf8 } from "../../lib/wallet/party-key";
import { useWallet } from "../../lib/wallet/WalletProvider";
import type { PairId } from "../../lib/signing";
import { PartyAccessBanner } from "../../components/AccessGate";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { DeadlineLabel } from "../../components/ClientTime";
import { FundingSourcePicker, useFundingSource } from "../../components/FundingSource";
import { LoopWalletBanner } from "../../components/WalletConnect";
import { IntentProgress, StatusBadge } from "../../components/StatusBadge";
import {
  TradingBalancesStrip,
  availableForSymbol,
  useTradingBalances,
} from "../../components/TradingBalances";
import { fundFromLoop, type FundFromLoopProgress } from "../../lib/fund-from-loop";
import { isLoopWalletEnabled } from "../../lib/wallet/config";

interface PairInfo {
  id: PairId;
  sell: string;
  buy: string;
  minSell: string;
  minBuy: string;
  maxTtlSeconds: number;
}

interface IntentView {
  intentId: string;
  makerParty: string;
  pair: PairId;
  sellAmount: string;
  minBuyAmount: string;
  fillBuyAmount?: string | null;
  winningSolver?: string | null;
  status: string;
  deadline: string;
  failureReason?: string | null;
}

function shortParty(party: string) {
  return `${party.slice(0, 12)}…${party.slice(-4)}`;
}

function involvement(intent: IntentView, party: string | null): "created" | "filled" {
  if (party && intent.winningSolver === party && intent.makerParty !== party) return "filled";
  return "created";
}

const TOKEN_COLORS: Record<string, string> = {
  CBTC: "#f7931a",
  USDCX: "#2775ca",
  USDCx: "#2775ca",
  CC: "#6366f1",
};

/** Preset TTLs offered in the UI (seconds), filtered by the pair's max. */
const TTL_PRESETS_SECONDS = [
  60, // 1 minute
  5 * 60, // 5 minutes
  15 * 60, // 15 minutes
  30 * 60, // 30 minutes
  60 * 60, // 1 hour
  6 * 60 * 60, // 6 hours
  12 * 60 * 60, // 12 hours
  24 * 60 * 60, // 1 day
] as const;

function ttlLabel(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const mins = seconds / 60;
    return mins === 1 ? "1 minute" : `${mins} minutes`;
  }
  if (seconds < 86400) {
    const hours = seconds / 3600;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  const days = seconds / 86400;
  return days === 1 ? "1 day" : `${days} days`;
}

function ttlOptionsForMax(maxSeconds: number): number[] {
  const opts = TTL_PRESETS_SECONDS.filter((s) => s <= maxSeconds);
  // Always include the configured max if it isn't already a preset.
  if (maxSeconds > 0 && !opts.includes(maxSeconds)) opts.push(maxSeconds);
  return opts.length > 0 ? opts : [Math.max(60, maxSeconds)];
}

function TokenChip({ symbol }: { symbol: string }) {
  const color = TOKEN_COLORS[symbol] ?? "#94a3b8";
  return (
    <span className="token-chip">
      <span className="token-chip-dot" style={{ background: color }} />
      {symbol}
    </span>
  );
}

export default function HomePage() {
  const { data: session } = useSession();
  const {
    kind: walletKind,
    wallet,
    status: walletStatus,
    connect,
    transfer,
    signIntent,
    signLoopIntent,
    submitLoopTransaction,
    readLoopHoldings,
  } =
    useWallet();
  const [payFrom, setPayFrom] = useFundingSource();
  const payingFromLoop = isLoopWalletEnabled() && payFrom === "loop";
  const loopHoldings = useLoopHoldings(payingFromLoop && walletStatus === "connected");
  const [fundProgress, setFundProgress] = useState<FundFromLoopProgress | "locking" | null>(
    null,
  );
  const [pairs, setPairs] = useState<PairInfo[]>([]);
  const [appParty, setAppParty] = useState<string | null>(null);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);
  // X-7: mirror the authoritative backend freeze so we disable the action in the
  // UI too (the server still rejects a frozen account's intents regardless).
  const [accountFrozen, setAccountFrozen] = useState(false);
  const [pair, setPair] = useState<PairId>("CBTC_USDCX");
  const [sellAmount, setSellAmount] = useState("0.01");
  const [minBuyAmount, setMinBuyAmount] = useState("10");
  /** Intent open window; default 5m. Clamped to pair.maxTtlSeconds on submit. */
  const [ttlSeconds, setTtlSeconds] = useState(300);
  const [quote, setQuote] = useState<QuoteView | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [intents, setIntents] = useState<IntentView[]>([]);
  const [loading, setLoading] = useState(false);
  const [activating, setActivating] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [pendingCancel, setPendingCancel] = useState<IntentView | null>(null);
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const [intentTab, setIntentTab] = useState<"open" | "history">("open");
  const [historyRole, setHistoryRole] = useState<"all" | "created" | "filled">("all");
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(
    null,
  );
  const [custody, setCustody] = useState<"hosted" | "external" | null>(null);
  const [tradingKey, setTradingKey] = useState<string | null>(null);
  const [pendingCommands, setPendingCommands] = useState<PendingCommandView[]>([]);
  const [signingId, setSigningId] = useState<string | null>(null);
  const {
    balances,
    loading: balancesLoading,
    error: balancesError,
    refresh: refreshBalances,
  } = useTradingBalances(Boolean(session?.user.email) || appParty);

  // Maker is the user's app (trading) party hosted on our validator, resolved
  // from the verified profile. Falls back to the linked Loop / session party.
  useEffect(() => {
    const email = session?.user.email;
    if (!email) return;
    let cancelled = false;
    void fetchWalletProfile(email)
      .then((profile) => {
        if (cancelled) return;
        setAccountFrozen(
          profile.accountStatus != null && profile.accountStatus !== "ACTIVE",
        );
        if (profile.appPartyId) {
          setAppParty(profile.appPartyId);
          setCustody(profile.custody === "external" ? "external" : "hosted");
          setAccountNotice(null);
        } else {
          // Never show Loop/canton party here — trading party is only the
          // validator-hosted app party after Activate.
          setAppParty(null);
          setAccountNotice(
            "No trading account yet — activate one on the Account page to start trading.",
          );
        }
      })
      .catch(() => {
        if (!cancelled) setAppParty(null);
      });
    return () => {
      cancelled = true;
    };
  }, [session?.user.email]);

  const selectedPair = pairs.find((p) => p.id === pair);
  const loopUnlocked =
    payingFromLoop && selectedPair && loopHoldings.holdings
      ? unlockedForSymbol(loopHoldings.holdings, selectedPair.sell)
      : null;
  const overLoopBalance = loopUnlocked != null && exceedsAvailable(sellAmount, loopUnlocked);
  const ttlOptions = selectedPair
    ? ttlOptionsForMax(selectedPair.maxTtlSeconds)
    : [...TTL_PRESETS_SECONDS];

  // Keep the selected TTL inside the pair's allowed max when pairs load / change.
  useEffect(() => {
    if (!selectedPair) return;
    if (ttlSeconds > selectedPair.maxTtlSeconds) {
      const opts = ttlOptionsForMax(selectedPair.maxTtlSeconds);
      setTtlSeconds(opts.includes(300) ? 300 : opts[opts.length - 1]!);
    }
  }, [selectedPair, ttlSeconds]);

  const refreshIntents = useCallback(async () => {
    // Lists RFQs this trading party created or filled. Wait until the real
    // app party is resolved — a placeholder maker returns nothing / 403.
    if (!appParty) {
      setIntents([]);
      return;
    }
    setRefreshing(true);
    try {
      const res = await api<{ intents: IntentView[] }>("/v1/intents");
      setIntents(res.intents);
    } catch (err) {
      setMessage({
        type: "error",
        text: err instanceof Error ? err.message : "Failed to load your intents",
      });
    } finally {
      setRefreshing(false);
    }
  }, [appParty]);

  useEffect(() => {
    api<{ pairs: PairInfo[] }>("/v1/pairs")
      .then((r) => {
        setPairs(r.pairs);
        // Keep the selected pair valid: a controlled <select> whose value is not
        // among its options renders the first option but keeps the stale state,
        // so the user would submit a pair the backend doesn't know (500). If the
        // current pair isn't offered, snap to the first available one.
        if (r.pairs.length > 0 && !r.pairs.some((p) => p.id === pair)) {
          setPair(r.pairs[0].id as PairId);
        }
      })
      .catch(() =>
        setMessage({
          type: "error",
          text: "Could not load pairs. Start the API with `pnpm all` in intent-swap.",
        }),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!appParty) return;
    let stopped = false;
    const run = () => {
      if (stopped) return;
      void fetchPendingCommands(appParty)
        .then((result) => {
          if (!stopped) setPendingCommands(result.commands);
        })
        .catch(() => undefined);
    };
    run();
    const timer = window.setInterval(run, 8_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [appParty]);

  const signCommand = useCallback(
    async (command: PendingCommandView) => {
      if (!appParty) return;
      setSigningId(command.id);
      try {
        await signOneCommand(appParty, command, submitLoopTransaction);
        setPendingCommands((rows) => rows.filter((row) => row.id !== command.id));
        setMessage({ type: "success", text: "Signature submitted." });
        await refreshIntents();
      } catch (err) {
        setMessage({
          type: "error",
          text: err instanceof Error ? err.message : "Could not sign that step",
        });
      } finally {
        setSigningId(null);
      }
    },
    [appParty, refreshIntents, submitLoopTransaction],
  );

  const cancelIntentHandler = useCallback(
    async (intentId: string) => {
      if (!appParty) {
        setPendingCancel(null);
        return;
      }
      setCancellingId(intentId);
      setMessage(null);
      try {
        await cancelIntent(appParty, intentId);
        setMessage({ type: "success", text: "Intent cancelled — locked funds returned." });
        await Promise.all([refreshIntents(), refreshBalances()]);
      } catch (err) {
        setMessage({
          type: "error",
          text: err instanceof Error ? err.message : "Failed to cancel intent",
        });
      } finally {
        setCancellingId(null);
        setPendingCancel(null);
      }
    },
    [appParty, refreshIntents, refreshBalances],
  );

  useEffect(() => {
    void refreshIntents();
  }, [refreshIntents]);

  // Each pair has its own minimum. Apply it once per selection so a later
  // pairs refresh does not wipe an amount the user already typed.
  // autoSizePair stays set until the first quote lifts that minimum up to the
  // $10 floor (and the buy-token minimum). A keystroke clears it.
  const amountsAppliedFor = useRef<string | null>(null);
  const autoSizePair = useRef<string | null>(null);
  const autoSizeAttempts = useRef(0);
  useEffect(() => {
    if (!selectedPair) return;
    if (amountsAppliedFor.current === selectedPair.id) return;
    amountsAppliedFor.current = selectedPair.id;
    autoSizePair.current = selectedPair.id;
    autoSizeAttempts.current = 0;
    setQuote(null);
    setQuoteError(null);
    setSellAmount(selectedPair.minSell);
    setMinBuyAmount(selectedPair.minBuy);
  }, [selectedPair]);

  // Live quote: fetch an indicative price and pre-fill minBuyAmount from
  // minReceive. The trader can edit that minimum before submit.
  useEffect(() => {
    if (!selectedPair) {
      setQuoteLoading(false);
      return;
    }
    const amt = Number(sellAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      setQuote(null);
      setQuoteError(null);
      setQuoteLoading(false);
      return;
    }
    let cancelled = false;
    setQuoteLoading(true);
    const handle = setTimeout(() => {
      fetchQuote(pair, sellAmount)
        .then((q) => {
          if (cancelled) return;
          if (selectedPair && autoSizePair.current === pair && autoSizeAttempts.current < 4) {
            const next = raisedSellAmount({
              sellAmount,
              notionalUsd: Number(q.notionalUsd),
              minNotionalUsd: q.minNotionalUsd,
              maxNotionalUsd: q.maxNotionalUsd,
              rate: Number(q.rate),
              minBuy: selectedPair.minBuy,
              minSell: selectedPair.minSell,
              sellDecimals: sellDecimals(selectedPair.sell),
            });
            if (next) {
              autoSizeAttempts.current += 1;
              setSellAmount(next);
              return;
            }
          }
          autoSizePair.current = null;
          setQuote(q);
          setQuoteError(null);
          setMinBuyAmount(q.minReceive);
        })
        .catch((err) => {
          if (cancelled) return;
          setQuote(null);
          setQuoteError(err instanceof Error ? err.message : "Quote unavailable");
        })
        .finally(() => {
          if (!cancelled) setQuoteLoading(false);
        });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [pair, sellAmount, selectedPair]);

  async function submitIntent() {
    const reject = (text: string) => {
      setConfirmSubmit(false);
      setMessage({ type: "error", text });
    };
    setMessage(null);
    if (!appParty) {
      reject("Activate a trading account on the Account page before submitting intents.");
      return;
    }
    if (!isValidAmount(sellAmount)) {
      reject("Enter a valid sell amount (a positive number).");
      return;
    }
    if (!isValidAmount(minBuyAmount)) {
      reject("Enter a valid minimum received amount (a positive number).");
      return;
    }
    // Don't sign against a stale/in-flight quote: the live quote updates
    // minBuyAmount, so submitting mid-refresh could sign terms that don't match
    // the price shown.
    if (quoteLoading) {
      reject("Hold on — fetching the latest price. Try again in a moment.");
      return;
    }
    if (quote && !quote.withinLimits) {
      reject(
        `Trade size ($${quote.notionalUsd}) must be between $${quote.minNotionalUsd} and $${quote.maxNotionalUsd}.`,
      );
      return;
    }
    const maxTtl = selectedPair?.maxTtlSeconds ?? 86400;
    const effectiveTtl = Math.min(Math.max(60, ttlSeconds), maxTtl);
    const useLoop = isLoopWalletEnabled() && payFrom === "loop";
    if (useLoop && walletStatus !== "connected") {
      reject("Connect Loop before paying from your wallet.");
      return;
    }
    if (!useLoop && selectedPair) {
      const helvexAvailable = availableForSymbol(balances, selectedPair.sell);
      if (helvexAvailable != null && exceedsAvailable(sellAmount, helvexAvailable)) {
        reject(
          `Amount is above the Helvex balance of ${formatAmount(helvexAvailable)} ${selectedPair.sell}.`,
        );
        return;
      }
    }
    setLoading(true);
    try {
      if (useLoop) {
        await fundFromLoop({
          appParty,
          symbol: selectedPair?.sell ?? pair.split("_")[0] ?? "CC",
          amount: normalizeAmount(sellAmount),
          transfer,
          readHoldings: readLoopHoldings,
          onProgress: setFundProgress,
        });
        await refreshBalances();
      }
      setFundProgress("locking");
      const intentId = crypto.randomUUID();
      const deadline = new Date(Date.now() + effectiveTtl * 1000).toISOString();
      const tradingDirect = payFrom === "direct";
      if (tradingDirect && !wallet?.partyId) {
        throw new Error("Connect Loop before trading directly from it.");
      }
      const payload = {
        domain: "intent-swap/v1" as const,
        intentId,
        maker: tradingDirect ? wallet!.partyId : appParty,
        pair,
        // Normalise BEFORE signing: the amount is part of the canonical signed
        // payload, so the server cannot trim it without invalidating the signature.
        sellAmount: normalizeAmount(sellAmount),
        minBuyAmount: normalizeAmount(minBuyAmount),
        deadline,
        nonce: Date.now(),
      };
      const signature = tradingDirect
        ? await signLoopIntent(payload)
        : custody === "external"
          ? `key:${await signUtf8(canonicalizeIntentPayload(payload))}`
          : await signIntent(payload);

      const created = await api<{ command?: PendingCommandView }>("/v1/intents", {
        method: "POST",
        headers: partyHeaders(appParty),
        body: JSON.stringify({ ...payload, signature }),
      });
      if (created.command) {
        await signOneCommand(appParty, created.command, submitLoopTransaction);
      }
      setMessage({ type: "success", text: "Intent submitted — solvers are now quoting." });
      await Promise.all([refreshIntents(), refreshBalances()]);
    } catch (err) {
      setMessage({
        type: "error",
        text: err instanceof Error ? err.message : "Failed to submit intent",
      });
    } finally {
      setLoading(false);
      setFundProgress(null);
      setConfirmSubmit(false);
    }
  }

  const activateAccount = useCallback(async () => {
    const email = session?.user.email;
    if (!email) return;
    // Guard against double-submit (rapid clicks firing duplicate onboards).
    if (activating) return;
    setActivating(true);
    setMessage(null);
    try {
      const profile = await fetchWalletProfile(email).catch(() => null);
      const { account, secretOnce } = await activateTradingAccount(
        email,
        profile?.loopPartyId ?? profile?.cantonPartyId ?? undefined,
      );
      setAppParty(account.appPartyId);
      setCustody(account.custody === "external" ? "external" : "hosted");
      setTradingKey(secretOnce ?? readPartyKey());
      setAccountNotice(null);
      setMessage({
        type: "success",
        text: secretOnce
          ? `Trading account activated. Save this key once — it is the only copy that can spend: ${secretOnce}`
          : isDemoMode()
            ? "Trading account activated"
            : `Trading account activated · ${account.appPartyId}`,
      });
    } catch (err) {
      setMessage({
        type: "error",
        text: err instanceof Error ? err.message : "Failed to activate account",
      });
    } finally {
      setActivating(false);
    }
  }, [session?.user.email, activating]);

  const OPEN_STATUSES = ["SUBMITTED", "LOCK_PENDING", "LOCKED", "MATCHED", "SETTLING"];
  const RESERVE_STATUSES = ["LOCK_PENDING", "LOCKED", "MATCHED", "SETTLING"];
  const HISTORY_STATUSES = ["SETTLED", "EXPIRED", "REFUNDED", "CANCELLED", "FAILED", "REFUNDING"];
  const deadlinePassed = (iso: string) => {
    const t = Date.parse(iso);
    return Number.isFinite(t) && t <= Date.now();
  };
  const visibleIntents = intents;
  const openIntents = visibleIntents.filter(
    (i) =>
      OPEN_STATUSES.includes(i.status) &&
      !(RESERVE_STATUSES.includes(i.status) && deadlinePassed(i.deadline)),
  );
  const historyIntents = visibleIntents.filter(
    (i) =>
      HISTORY_STATUSES.includes(i.status) ||
      (RESERVE_STATUSES.includes(i.status) && deadlinePassed(i.deadline)),
  );
  const createdHistory = historyIntents.filter((i) => involvement(i, appParty) === "created");
  const filledHistory = historyIntents.filter((i) => involvement(i, appParty) === "filled");
  const filteredHistory =
    historyRole === "created"
      ? createdHistory
      : historyRole === "filled"
        ? filledHistory
        : historyIntents;
  const listedIntents = intentTab === "open" ? openIntents : filteredHistory;
  const sellAvailable = selectedPair
    ? availableForSymbol(balances, selectedPair.sell)
    : null;
  const overHelvexBalance =
    !payingFromLoop && sellAvailable != null && exceedsAvailable(sellAmount, sellAvailable);

  return (
    <div className="rfq-desk">
      <section className="hero-premium hero-compact">
        <div className="hero-premium-content">
          <span className="hero-eyebrow">Trader-first RFQ · Canton Network</span>
          <h1>
            Set your minimum,
            <span className="hero-gradient"> lock & settle</span>
          </h1>
          <p>
            You set the minimum you&apos;ll receive. Solvers bid to meet or beat it. Helvex locks
            the sell leg; settlement is atomic.
          </p>
        </div>
        <div className="hero-metrics">
          <div className="hero-metric">
            <span className="hero-metric-value">{openIntents.length}</span>
            <span className="hero-metric-label">Open RFQs</span>
          </div>
          <div className="hero-metric">
            <span className="hero-metric-value">{historyIntents.filter((i) => i.status === "SETTLED").length}</span>
            <span className="hero-metric-label">Settled</span>
          </div>
          <div className="hero-metric">
            <span className="hero-metric-value">{pairs.length || "—"}</span>
            <span className="hero-metric-label">Pairs</span>
          </div>
        </div>
      </section>

      {payFrom === "loop" && <LoopWalletBanner />}

      <TradingBalancesStrip
        appParty={appParty}
        highlightSymbol={selectedPair?.sell}
        balances={balances}
        loading={balancesLoading}
        error={balancesError}
        onRefresh={() => void refreshBalances()}
      />

      {pendingCommands.length > 0 && (
        <section className="panel panel-glass">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">Signature needed</h2>
              <p className="panel-subtitle">Nothing is signed until you press the button</p>
            </div>
          </div>
          <div>
            {pendingCommands.map((command) => (
              <div
                key={command.id}
                className="field"
                style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.75rem" }}
              >
                <span>
                  {commandLabel(command.kind)}
                  <span className="field-hint"> {command.intentId.slice(0, 8)}</span>
                </span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={signingId === command.id}
                  onClick={() => void signCommand(command)}
                >
                  {signingId === command.id ? "Signing…" : "Sign"}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="rfq-ticket-grid">
        <section className="panel panel-glass panel-swap">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">1 · Create RFQ</h2>
              <p className="panel-subtitle">Pay from · pair · size · expiry</p>
            </div>
            {selectedPair && (
              <div className="pair-badge">
                <TokenChip symbol={selectedPair.sell} />
                <span className="pair-arrow">→</span>
                <TokenChip symbol={selectedPair.buy} />
              </div>
            )}
          </div>

          <FundingSourcePicker
            value={payFrom}
            onChange={setPayFrom}
            purpose="create"
            loopConnected={walletStatus === "connected"}
            loopParty={wallet?.partyId}
            connecting={walletStatus === "connecting"}
            onConnect={() => void connect()}
          />

          {!isDemoMode() && (
            <div className="field">
              <label htmlFor="maker">Your trading party (Helvex app party)</label>
              <input
                id="maker"
                value={appParty ?? ""}
                placeholder="Not activated — allocate via Activate now"
                spellCheck={false}
                className="input-mono"
                readOnly
              />
              {accountNotice && (
                <p className="field-hint">
                  {accountNotice}{" "}
                  <button
                    type="button"
                    className="link-button"
                    onClick={activateAccount}
                    disabled={activating}
                  >
                    {activating ? "Activating…" : "Activate now"}
                  </button>
                </p>
              )}
              {payFrom === "loop" && walletKind === "loop" && !wallet?.partyId && (
                <p className="field-hint">Connect Loop above to pay from your wallet.</p>
              )}
            </div>
          )}

          {accountNotice && isDemoMode() && (
            <p className="field-hint">
              {accountNotice.replace(/·\s+\S+$/, "")}{" "}
              <button
                type="button"
                className="link-button"
                onClick={activateAccount}
                disabled={activating}
              >
                {activating ? "Activating…" : "Activate now"}
              </button>
            </p>
          )}

          {!isDemoMode() && (tradingKey || (appParty && custody !== "external")) ? (
            <div className="field">
              <label htmlFor="trading-key">Trading key</label>
              {tradingKey ? (
                <>
                  <textarea id="trading-key" className="input-mono" readOnly rows={3} value={tradingKey} />
                  <p className="field-hint">
                    Copy this into ACCOUNT_A_TRADING_KEY or ACCOUNT_B_TRADING_KEY. The API key cannot sign a swap.
                  </p>
                </>
              ) : (
                <>
                  <p className="field-hint">
                    This party is still hosted. Create a trading key and enter the account password to move the balance.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void activateAccount()}
                    disabled={activating}
                  >
                    {activating ? "Creating…" : "Create trading key"}
                  </button>
                </>
              )}
            </div>
          ) : null}

          {appParty && !isDemoMode() ? (
            <PartyAccessBanner partyId={appParty} roleLabel="Trading" />
          ) : null}

          <div className="field">
            <label htmlFor="pair">Trading pair</label>
            <select id="pair" value={pair} onChange={(e) => setPair(e.target.value as PairId)}>
              {pairs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.sell} → {p.buy}
                </option>
              ))}
            </select>
          </div>

          <div className="swap-flow swap-flow-premium">
            <div className="swap-leg swap-leg-premium">
              <div className="swap-leg-head">
                <span className="swap-leg-label">You sell</span>
                {selectedPair && <TokenChip symbol={selectedPair.sell} />}
              </div>
              <input
                type="text"
                inputMode="decimal"
                value={sellAmount}
                onChange={(e) => {
                  autoSizePair.current = null;
                  setSellAmount(e.target.value);
                }}
                placeholder={selectedPair?.minSell ?? "0"}
                aria-label="Sell amount"
                className="swap-amount-input"
              />
              {selectedPair && (
                <p className="field-hint">
                  Minimum {selectedPair.minSell} {selectedPair.sell}
                  {payingFromLoop ? (
                    <>
                      {" "}
                      · Loop available{" "}
                      {loopUnlocked == null ? "…" : formatAmount(loopUnlocked)} {selectedPair.sell}
                    </>
                  ) : (
                    sellAvailable != null && (
                      <>
                        {" "}
                        · Helvex available {formatAmount(sellAvailable)} {selectedPair.sell}
                      </>
                    )
                  )}
                </p>
              )}
            </div>

            <div className="swap-divider swap-divider-premium">
              <span className="swap-divider-icon">⇅</span>
            </div>

            <div className="swap-leg swap-leg-premium">
              <div className="swap-leg-head">
                <span className="swap-leg-label">Minimum you'll receive</span>
                {selectedPair && <TokenChip symbol={selectedPair.buy} />}
              </div>
              <input
                type="text"
                inputMode="decimal"
                value={minBuyAmount}
                onChange={(e) => setMinBuyAmount(e.target.value)}
                placeholder={selectedPair?.minBuy ?? "0"}
                aria-label="Minimum you'll receive"
                className="swap-amount-input"
              />
              {selectedPair && (
                <p className="field-hint">
                  Smallest allowed {formatAmount(selectedPair.minBuy)} {selectedPair.buy}. Solvers
                  must meet or exceed this amount. A qualifying bid is not a guaranteed fill.
                </p>
              )}
            </div>
          </div>

          <div className="field">
            <label htmlFor="ttl">RFQ expires in</label>
            <select
              id="ttl"
              value={ttlSeconds}
              onChange={(e) => setTtlSeconds(Number(e.target.value))}
            >
              {ttlOptions.map((s) => (
                <option key={s} value={s}>
                  {ttlLabel(s)}
                </option>
              ))}
            </select>
            <p className="field-hint">
              How long solvers may fill. Max {ttlLabel(selectedPair?.maxTtlSeconds ?? 86400)}.
              Unfilled RFQs refund after expiry.
            </p>
          </div>

          {payingFromLoop && walletStatus === "connected" && (overLoopBalance || loopHoldings.error) && (
            <div className="alert alert-error" role="alert">
              {overLoopBalance && selectedPair
                ? `Amount is above the Loop balance of ${formatAmount(loopUnlocked)} ${selectedPair.sell}.`
                : loopHoldings.error}
            </div>
          )}
          {!payingFromLoop && overHelvexBalance && selectedPair && (
            <div className="alert alert-error" role="alert">
              Amount is above the Helvex balance of {formatAmount(sellAvailable)} {selectedPair.sell}.
            </div>
          )}

          <button
            type="button"
            className="btn btn-primary btn-glow"
            onClick={() => setConfirmSubmit(true)}
            disabled={
              loading ||
              quoteLoading ||
              pairs.length === 0 ||
              accountFrozen ||
              (quote ? !quote.withinLimits : false) ||
              (payFrom === "loop" && isLoopWalletEnabled() && walletStatus !== "connected") ||
              (payingFromLoop &&
                walletStatus === "connected" &&
                (loopHoldings.loading || Boolean(loopHoldings.error) || overLoopBalance || loopUnlocked == null)) ||
              overHelvexBalance
            }
          >
            {loading ? (
              <>
                <span className="spinner" />
                {fundProgress === "preparing"
                  ? "Preparing…"
                  : fundProgress === "awaiting_loop"
                    ? "Waiting for Loop approval…"
                    : fundProgress === "crediting"
                      ? "Crediting on Helvex…"
                      : fundProgress === "locking"
                        ? "Locking RFQ…"
                        : "Submitting…"}
              </>
            ) : payFrom === "loop" && isLoopWalletEnabled() ? (
              "Approve in Loop and submit"
            ) : (
              "Submit signed RFQ"
            )}
          </button>
          <ConfirmDialog
            open={confirmSubmit}
            titleId="rfq-confirm-title"
            title="Confirm RFQ"
            confirmLabel="Submit RFQ"
            busy={loading}
            onClose={() => {
              if (!loading) setConfirmSubmit(false);
            }}
            onConfirm={() => void submitIntent()}
          >
            <p>Confirm that you want to submit this transaction.</p>
            <p>
              Once confirmed,{" "}
              <strong>
                {normalizeAmount(sellAmount)} {selectedPair?.sell ?? "tokens"}
              </strong>{" "}
              will be locked. You will not be able to move those funds unless you cancel this RFQ.
            </p>
            <p>
              Solvers must meet or exceed your minimum of{" "}
              <strong>
                {normalizeAmount(minBuyAmount)} {selectedPair?.buy ?? ""}
              </strong>
              . Helvex app fee is{" "}
              {quote && quote.feeBps > 0 ? `${(quote.feeBps / 100).toFixed(2)}%` : "0 bps"}. Canton
              network traffic in CC still applies.
            </p>
          </ConfirmDialog>
          <ConfirmDialog
            open={pendingCancel != null}
            titleId="rfq-cancel-title"
            title="Cancel RFQ"
            confirmLabel="Cancel RFQ"
            dismissLabel="Keep RFQ"
            busy={pendingCancel != null && cancellingId === pendingCancel.intentId}
            onClose={() => {
              if (!cancellingId) setPendingCancel(null);
            }}
            onConfirm={() => {
              if (pendingCancel) void cancelIntentHandler(pendingCancel.intentId);
            }}
          >
            <p>Confirm that you want to cancel this RFQ.</p>
            <p>
              Once confirmed,{" "}
              <strong>
                {pendingCancel
                  ? `${formatAmount(pendingCancel.sellAmount)} ${pendingCancel.pair.split("_")[0] ?? ""}`
                  : ""}
              </strong>{" "}
              will be unlocked and returned. You will be able to move those funds again.
            </p>
          </ConfirmDialog>

          {accountFrozen && (
            <div className="alert alert-error">
              Your account is not active — trading is paused. Contact support.
            </div>
          )}

          {message && (
            <div className={`alert alert-${message.type === "success" ? "success" : "error"}`}>
              {message.text}
            </div>
          )}
        </section>

        <aside className="panel panel-glass quote-panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">2 · Indicative quote</h2>
              <p className="panel-subtitle">Live mid · review before you sign</p>
            </div>
          </div>

          {!selectedPair ? (
            <div className="empty-state empty-state-premium">
              <p>Select a pair</p>
            </div>
          ) : quoteLoading && !quote ? (
            <div className="quote-loading">
              <span className="spinner" />
              <span>Fetching live price…</span>
            </div>
          ) : quote ? (
            <div className="quote-body">
              <div className="quote-hero">
                <span className="quote-hero-label">Rate</span>
                <span className="quote-hero-value">
                  1 {selectedPair.sell} ≈ {formatAmount(quote.rate)} {selectedPair.buy}
                </span>
              </div>
              <div className="quote-rows">
                <div className="swap-summary-row">
                  <span>Estimated receive</span>
                  <span className="swap-summary-value">
                    {formatAmount(quote.estReceive)} {selectedPair.buy}
                  </span>
                </div>
                <div className="swap-summary-row">
                  <span>Minimum you'll receive</span>
                  <span className="swap-summary-value">
                    {formatAmount(minBuyAmount || quote.minReceive)} {selectedPair.buy}
                  </span>
                </div>
                <div className="swap-summary-row">
                  <span>Helvex app fee</span>
                  <span className="swap-summary-value">
                    {quote.feeBps > 0 ? `${(quote.feeBps / 100).toFixed(2)}%` : "0 bps"}
                  </span>
                </div>
                <div className="swap-summary-row">
                  <span>Notional</span>
                  <span className="swap-summary-value">≈ ${quote.notionalUsd}</span>
                </div>
              </div>
              <p className={`field-hint${quote.withinLimits ? "" : " field-hint-error"}`}>
                Limit ${quote.minNotionalUsd}–${quote.maxNotionalUsd}
                {quote.withinLimits ? "" : " — out of range"}
              </p>
              <p className="field-hint">
                Indicative · refresh before signing (valid ~{quote.ttlSeconds}s). Solvers must meet
                or exceed your minimum. A qualifying bid is not a guaranteed fill. Canton network
                traffic in CC still applies.
              </p>
            </div>
          ) : (
            <div className="empty-state empty-state-premium">
              <p>{quoteError ? "Live price unavailable" : "Enter a sell amount"}</p>
              <span className="empty-state-sub">
                {quoteError
                  ? "Set your minimum receive manually in the RFQ ticket."
                  : "Quote appears once size is valid."}
              </span>
            </div>
          )}
        </aside>
      </div>

      <section className="panel panel-glass intent-book">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">3 · Your activity</h2>
            <p className="panel-subtitle">
              RFQs you created and RFQs you filled · same book for both sides
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={refreshIntents}
            disabled={refreshing}
          >
            {refreshing ? "…" : "Refresh"}
          </button>
        </div>

        <div className="intent-tabs" role="tablist" aria-label="RFQ lists">
          <button
            type="button"
            role="tab"
            aria-selected={intentTab === "open"}
            className={`intent-tab${intentTab === "open" ? " active" : ""}`}
            onClick={() => setIntentTab("open")}
          >
            Open ({openIntents.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={intentTab === "history"}
            className={`intent-tab${intentTab === "history" ? " active" : ""}`}
            onClick={() => setIntentTab("history")}
          >
            Settled & closed ({historyIntents.length})
          </button>
        </div>

        {intentTab === "history" && historyIntents.length > 0 && (
          <div className="intent-role-filters" role="group" aria-label="History role">
            <button
              type="button"
              className={`intent-role-filter${historyRole === "all" ? " active" : ""}`}
              onClick={() => setHistoryRole("all")}
            >
              All ({historyIntents.length})
            </button>
            <button
              type="button"
              className={`intent-role-filter${historyRole === "created" ? " active" : ""}`}
              onClick={() => setHistoryRole("created")}
            >
              Created ({createdHistory.length})
            </button>
            <button
              type="button"
              className={`intent-role-filter${historyRole === "filled" ? " active" : ""}`}
              onClick={() => setHistoryRole("filled")}
            >
              Filled ({filledHistory.length})
            </button>
          </div>
        )}

        {listedIntents.length === 0 ? (
          <div className="empty-state empty-state-premium">
            <div className="empty-state-icon">◎</div>
            <p>
              {intentTab === "open"
                ? "No open RFQs"
                : historyRole === "filled"
                  ? "No fills yet"
                  : historyRole === "created"
                    ? "No created RFQs in history"
                    : "No settled RFQs yet"}
            </p>
            <span className="empty-state-sub">
              {intentTab === "open"
                ? "Submit an RFQ above or fill one on the solver desk — both stay here through settle"
                : historyRole === "filled"
                  ? "Accept a LOCKED RFQ on Fill intents — it appears here after MATCHED"
                  : "Completed and expired RFQs you created or filled appear here"}
            </span>
          </div>
        ) : (
          <div className="intent-list intent-list-grid">
            {listedIntents.map((intent) => {
              const [sell, buy] = intent.pair.split("_");
              const role = involvement(intent, appParty);
              const isMaker = Boolean(appParty && intent.makerParty === appParty);
              const cancellable =
                isMaker && ["SUBMITTED", "LOCK_PENDING", "LOCKED"].includes(intent.status);
              return (
                <article key={intent.intentId} className="intent-card intent-card-premium">
                  <div className="intent-card-top">
                    <div>
                      <div className="intent-pair">
                        <TokenChip symbol={sell} />
                        <span className="pair-arrow-sm">→</span>
                        <TokenChip symbol={buy} />
                      </div>
                      <div className="intent-amounts">
                        {role === "filled" ? (
                          <>
                            You paid {formatAmount(intent.fillBuyAmount ?? intent.minBuyAmount)}{" "}
                            {buy} · received {formatAmount(intent.sellAmount)} {sell}
                          </>
                        ) : (
                          <>
                            Sell {formatAmount(intent.sellAmount)} · Minimum you'll receive{" "}
                            {formatAmount(intent.minBuyAmount)}
                            {intent.fillBuyAmount
                              ? ` · Filled ${formatAmount(intent.fillBuyAmount)}`
                              : ""}
                          </>
                        )}
                      </div>
                    </div>
                    <div className="intent-card-badges">
                      <span className={`intent-role-badge intent-role-badge-${role}`}>
                        {role === "filled" ? "Filled" : "Created"}
                      </span>
                      <StatusBadge status={intent.status} />
                    </div>
                  </div>
                  <IntentProgress status={intent.status} />
                  <div className="intent-meta">
                    <DeadlineLabel iso={intent.deadline} />
                    {role === "filled" ? (
                      <span title={intent.makerParty}>Maker {shortParty(intent.makerParty)}</span>
                    ) : intent.winningSolver ? (
                      <span title={intent.winningSolver}>
                        Solver {shortParty(intent.winningSolver)}
                      </span>
                    ) : (
                      <span>Waiting for a fill</span>
                    )}
                    <span className="intent-id" title={intent.intentId}>
                      {intent.intentId.slice(0, 8)}…{intent.intentId.slice(-4)}
                    </span>
                  </div>
                  {RESERVE_STATUSES.includes(intent.status) && deadlinePassed(intent.deadline) && (
                    <p className="intent-amounts">
                      Deadline passed — this RFQ no longer reduces your available balance.
                      {intent.failureReason ? ` ${intent.failureReason}` : ""}
                    </p>
                  )}
                  {cancellable && (
                    <div className="intent-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setPendingCancel(intent)}
                        disabled={cancellingId === intent.intentId}
                      >
                        {cancellingId === intent.intentId ? "Cancelling…" : "Cancel RFQ"}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
