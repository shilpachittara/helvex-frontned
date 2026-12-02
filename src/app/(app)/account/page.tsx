"use client";

import { useSession } from "next-auth/react";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { activateTradingAccount } from "../../../lib/activate-account";
import {
  acceptPendingDeposits,
  createApiKey,
  fetchBalances,
  fetchWalletProfile,
  listApiKeys,
  listDeposits,
  listPendingDeposits,
  listTransfers,
  listWithdrawals,
  abandonDeposit,
  prepareDeposit,
  prepareWithdrawal,
  requestWithdrawal,
  revokeApiKey,
  sendTransfer,
  changePassword,
  type ApiKeyScope,
  type ApiKeyView,
  type BalanceView,
  type DepositView,
  type Instrument,
  type PendingInboundDeposit,
  type TransferView,
  type WalletProfile,
  type WithdrawalView,
} from "../../../lib/api";
import { exceedsAvailable, isValidAmount, normalizeAmount } from "../../../lib/amount";
import { unlockedForSymbol } from "../../../lib/loop-holdings";
import { useLoopHoldings } from "../../../lib/use-loop-holdings";
import { isDemoMode } from "../../../lib/demo-mode";
import { formatAmount, formatBalanceAmount } from "../../../lib/format-amount";
import { formatUtcDate, formatUtcDateTime } from "../../../lib/format-time";
import { signOneCommand } from "../../../lib/sign-pending";
import { readPartyKey } from "../../../lib/wallet/party-key";
import { useWallet } from "../../../lib/wallet/WalletProvider";

const INSTRUMENTS: Instrument[] = ["CC", "CBTC", "USDCX"];
const CURRENCIES: { id: Instrument; label: string }[] = [
  { id: "CC", label: "CC" },
  { id: "CBTC", label: "CBTC" },
  { id: "USDCX", label: "USDCx" },
];

function currencyLabel(instrument: Instrument): string {
  return CURRENCIES.find((c) => c.id === instrument)?.label ?? instrument;
}

function balanceFor(balances: BalanceView[], instrument: Instrument): string {
  const label = currencyLabel(instrument);
  const match = balances.find(
    (b) =>
      b.symbol === instrument ||
      b.symbol === label ||
      b.instrument === instrument ||
      b.instrument === label ||
      (instrument === "CC" && (b.instrument === "Amulet" || b.symbol === "Amulet")),
  );
  return match?.available ?? "0";
}
const SCOPES: ApiKeyScope[] = ["read", "maker", "solver", "withdraw", "transfer"];

function newIdempotencyKey(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/** Loop wallet web app for the configured network — where transfers are approved. */
function loopWalletUrl(): string {
  const network = (process.env.NEXT_PUBLIC_LOOP_NETWORK ?? "").trim().toLowerCase();
  if (network === "mainnet") return "https://cantonloop.com";
  if (network === "devnet") return "https://devnet.cantonloop.com";
  return "https://testnet.cantonloop.com";
}

/** Compact party id for UI footers (full value stays in title/tooltip). */
function shortPartyId(partyId: string): string {
  const parts = partyId.split("::");
  if (parts.length !== 2) {
    return partyId.length > 28 ? `${partyId.slice(0, 12)}…${partyId.slice(-8)}` : partyId;
  }
  const hint = parts[0].length > 12 ? `${parts[0].slice(0, 10)}…` : parts[0];
  return `${hint}::${parts[1].slice(0, 8)}…`;
}

type Notice = { type: "success" | "error"; text: string } | null;

export default function AccountPage() {
  const { data: session } = useSession();
  const {
    transfer,
    kind: walletKind,
    wallet,
    status: walletStatus,
    connect: connectWallet,
  } = useWallet();
  const email = session?.user.email ?? null;

  const [profile, setProfile] = useState<WalletProfile | null>(null);
  const [appParty, setAppParty] = useState<string | null>(null);
  const [balances, setBalances] = useState<BalanceView[]>([]);
  const [deposits, setDeposits] = useState<DepositView[]>([]);
  const [pendingInbound, setPendingInbound] = useState<PendingInboundDeposit[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalView[]>([]);
  const [transfers, setTransfers] = useState<TransferView[]>([]);
  const [apiKeys, setApiKeys] = useState<ApiKeyView[]>([]);
  const [loading, setLoading] = useState(true);
  const [activating, setActivating] = useState(false);
  const [tradingKey, setTradingKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  useEffect(() => {
    setTradingKey(readPartyKey());
  }, []);

  const loadProfile = useCallback(async () => {
    if (!email) return;
    const p = await fetchWalletProfile(email);
    setProfile(p);
    setAppParty(p.appPartyId);
    return p;
  }, [email]);

  const loadAccountData = useCallback(async (party: string) => {
    // Use allSettled so one failing section doesn't blank the others, but DON'T
    // silently substitute empty data on failure — that could show "no balances"
    // during an auth/outage error and make a funded user think they have zero.
    const [b, d, p, w, t, k] = await Promise.allSettled([
      fetchBalances(party),
      listDeposits(party),
      listPendingDeposits(party),
      listWithdrawals(party),
      listTransfers(party),
      listApiKeys(party),
    ]);
    if (b.status === "fulfilled") setBalances(b.value.balances);
    if (d.status === "fulfilled") setDeposits(d.value.deposits);
    if (p.status === "fulfilled") setPendingInbound(p.value.pending);
    if (w.status === "fulfilled") setWithdrawals(w.value.withdrawals);
    if (t.status === "fulfilled") setTransfers(t.value.transfers);
    if (k.status === "fulfilled") setApiKeys(k.value.keys);
    const failed = [b, d, p, w, t, k].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed.length > 0) {
      const reason = failed
        .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)))
        .find(Boolean);
      const msg = reason ?? "";
      const ledgerDenied = /403|security-sensitive|Active contracts/i.test(msg);
      const ledgerUnreachable =
        /timeout|fetch failed|ECONNREFUSED|ENOTFOUND|UND_ERR_CONNECT|Connect Timeout/i.test(msg);
      setNotice({
        type: "error",
        text: ledgerDenied
          ? "Balances unavailable: ledger user cannot read this party yet (missing CanReadAs). Re-activate or grant rights on the participant, then refresh."
          : ledgerUnreachable
            ? "Ledger unreachable — Canton JSON API timed out. Check validator ELB/security group or run kubectl port-forward to the participant, then refresh."
            : `Some account data could not be loaded${msg ? `: ${msg}` : ""}. Refresh to retry.`,
      });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const p = await loadProfile();
        if (!cancelled && p?.appPartyId) {
          await loadAccountData(p.appPartyId);
        }
      } catch (err) {
        // The profile endpoint returns a record (with a null appPartyId) for
        // brand-new users, so a thrown error is a real failure — surface it
        // instead of silently showing the "activate account" state.
        if (!cancelled) {
          setNotice({
            type: "error",
            text: err instanceof Error ? err.message : "Could not load your account.",
          });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadProfile, loadAccountData]);

  const refresh = useCallback(async () => {
    if (appParty) await loadAccountData(appParty);
  }, [appParty, loadAccountData]);

  async function activate() {
    if (!email || activating) return;
    setActivating(true);
    setNotice(null);
    try {
      const { account, secretOnce } = await activateTradingAccount(
        email,
        profile?.loopPartyId ?? undefined,
      );
      setAppParty(account.appPartyId);
      setTradingKey(secretOnce ?? readPartyKey());
      await loadProfile();
      await loadAccountData(account.appPartyId);
      setNotice({
        type: "success",
        text: secretOnce
          ? `Trading account activated. Save this key once — it is the only copy that can spend: ${secretOnce}`
          : "Trading account activated.",
      });
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Activation failed" });
    } finally {
      setActivating(false);
    }
  }

  return (
    <div className="account-page">
      <section className="hero-premium hero-compact">
        <div className="hero-premium-content">
          <span className="hero-eyebrow">Account · Custody</span>
          <h1>Deposit, trade, withdraw</h1>
          <p>
            Deposit from your Loop wallet into your app party on our validator, trade with low
            latency, and withdraw back to Loop. The ledger is the source of truth.
          </p>
        </div>
      </section>

      {notice && (
        <div className={`alert alert-${notice.type === "success" ? "success" : "error"}`}>
          {notice.text}
        </div>
      )}

      {loading ? (
        <div className="empty-state empty-state-premium">
          <span className="spinner" /> Loading account…
        </div>
      ) : !appParty ? (
        <div className="account-sections">
          <WalletCard onLinked={loadProfile} />

          <section className="panel panel-glass account-section">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Activate trading account</h2>
                <p className="panel-subtitle">
                  Your browser holds the only key that can spend this balance. Deposit from Loop,
                  trade here, and withdraw back to the Loop party you proved. You can also trade
                  directly from Loop without depositing.
                </p>
              </div>
            </div>
            <div className="account-identity">
              <IdRow label="Login" value={email ?? "—"} />
              <IdRow label="Linked Loop party" value={profile?.loopPartyId ?? profile?.cantonPartyId ?? "Not linked"} />
            </div>
            {!profile?.loopPartyId && !profile?.cantonPartyId && (
              <p className="field-hint">
                Connect your Loop wallet above so withdrawals can be locked to your address. You
                can also activate now and connect later.
              </p>
            )}
            <button
              type="button"
              className="btn btn-primary btn-glow"
              onClick={activate}
              disabled={activating}
            >
              {activating ? "Creating…" : "Create trading key"}
            </button>
          </section>
        </div>
      ) : (
        <div className="account-sections">
          <WalletCard onLinked={loadProfile} />

          <section className="panel panel-glass account-section">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Identity</h2>
                <p className="panel-subtitle">Your parties</p>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={refresh}>
                Refresh
              </button>
            </div>
            <div className="account-identity">
              <IdRow label="App party (trading)" value={appParty} mono />
              <IdRow
                label="Linked Loop party (withdraw destination)"
                value={
                  isDemoMode()
                    ? profile?.loopPartyId || profile?.cantonPartyId
                      ? "Linked (hidden in demo)"
                      : "Not linked — connect to link it"
                    : (profile?.loopPartyId ?? profile?.cantonPartyId ?? "Not linked")
                }
                mono={!isDemoMode()}
              />
              {profile?.sponsoredCc && parseFloat(profile.sponsoredCc) > 0 && (
                <IdRow label="Traffic sponsored" value={`${formatAmount(profile.sponsoredCc)} CC`} />
              )}
            </div>
            {profile?.accountStatus && profile.accountStatus !== "ACTIVE" && (
              <div className="alert alert-error">
                Account {profile.accountStatus.toLowerCase()} — trading and withdrawals are paused.
                Contact support.
              </div>
            )}
          </section>

          <section className="panel panel-glass account-section">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Trading key</h2>
                <p className="panel-subtitle">
                  Paste this into ACCOUNT_A_TRADING_KEY or ACCOUNT_B_TRADING_KEY. The API key cannot sign a swap.
                </p>
              </div>
            </div>
            {tradingKey ? (
              <div className="field">
                <label htmlFor="trading-key">Trading key</label>
                <textarea id="trading-key" className="input-mono" readOnly rows={4} value={tradingKey} />
                <CopyButton value={tradingKey} label="Copy trading key" />
              </div>
            ) : profile?.custody === "external" ? (
              <p className="field-hint">
                This account already has a trading key. It is stored in the browser that created it, and this browser does not have a copy.
              </p>
            ) : (
              <>
                <p className="field-hint">
                  This balance is still hosted on the validator. Create a trading key and enter the account password to move it.
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-glow"
                  onClick={activate}
                  disabled={activating}
                >
                  {activating ? "Creating…" : "Create trading key"}
                </button>
              </>
            )}
          </section>

          <BalancesPanel balances={balances} />

          <PendingInboundPanel
            appParty={appParty}
            pending={pendingInbound}
            onDone={async (n) => {
              setNotice(n);
              await refresh();
            }}
          />

          <section className="fund-ops account-section">
            <DepositPanel
              appParty={appParty}
              loopReady={walletKind === "loop" && Boolean(wallet?.partyId)}
              connecting={walletStatus === "connecting"}
              onConnect={connectWallet}
              transfer={transfer}
              onRefresh={refresh}
              onDone={async (n) => {
                setNotice(n);
                await refresh();
              }}
            />
            <WithdrawPanel
              appParty={appParty}
              balances={balances}
              destination={profile?.loopPartyId ?? profile?.cantonPartyId ?? null}
              connecting={walletStatus === "connecting"}
              onConnect={connectWallet}
              onDone={async (n) => {
                setNotice(n);
                await refresh();
              }}
            />
          </section>

          <SendPanel
            appParty={appParty}
            onDone={async (n) => {
              setNotice(n);
              await refresh();
            }}
          />

          <ChangePasswordPanel
            onDone={(n) => {
              setNotice(n);
            }}
          />

          <DepositsHistory deposits={deposits} />

          <WithdrawalsHistory
            withdrawals={withdrawals}
            appParty={appParty}
            external={profile?.custody === "external"}
            onSigned={async () => {
              if (appParty) await loadAccountData(appParty);
            }}
            onDone={setNotice}
          />

          <TransfersHistory transfers={transfers} />

          <ApiKeysPanel
            appParty={appParty}
            keys={apiKeys}
            onChanged={refresh}
            setNotice={setNotice}
          />
        </div>
      )}
    </div>
  );
}

function IdRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="account-id-row">
      <span className="account-id-label">{label}</span>
      <span className={mono ? "input-mono account-id-value" : "account-id-value"}>{value}</span>
    </div>
  );
}

function CopyButton({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm copy-btn"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        });
      }}
    >
      {copied ? "Copied ✓" : (label ?? "Copy")}
    </button>
  );
}

/**
 * Connection status, connect/disconnect, and link errors. The linked party
 * itself is shown once, under Identity.
 */
function WalletCard({
  onLinked,
}: {
  onLinked: () => Promise<WalletProfile | undefined>;
}) {
  const { kind, status, wallet, error, linkMessage, linkState, connect, disconnect } = useWallet();

  // A successful link updates loopPartyId server-side — pull the fresh profile
  // so the "Linked Loop party" rows on this page update without a reload.
  useEffect(() => {
    if (linkState === "linked") void onLinked();
  }, [linkState, onLinked]);

  if (kind !== "loop") return null;

  const connected = status === "connected" && Boolean(wallet?.partyId);

  return (
    <section className="panel panel-glass account-section wallet-card">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Loop wallet</h2>
          <p className="panel-subtitle">
            Deposits are approved in Loop; withdrawals return to your linked Loop party
          </p>
        </div>
        {connected ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={disconnect}>
            Disconnect
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void connect()}
            disabled={status === "connecting"}
          >
            {status === "connecting" ? "Connecting…" : "Connect Loop Wallet"}
          </button>
        )}
      </div>

      <div className="account-identity">
        <div className="account-id-row">
          <span className="account-id-label">Status</span>
          <span className="account-id-value">
            <span className={`wallet-dot ${connected ? "on" : status === "connecting" ? "mid" : "off"}`} />
            {connected
              ? linkState === "linking"
                ? "Connected — linking to your account…"
                : "Connected"
              : status === "connecting"
                ? "Waiting for Loop popup…"
                : "Not connected"}
          </span>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {!error && linkMessage && linkState !== "linked" && (
        <div className="alert alert-info">{linkMessage}</div>
      )}

      {!connected && status !== "connecting" && (
        <p className="field-hint">
          Click <strong>Connect Loop Wallet</strong> and approve in the Loop popup (allow popups
          for this site). Use the same email as your Helvex login — the wallet links
          automatically and becomes your locked withdrawal destination.
        </p>
      )}
    </section>
  );
}

function BalancesPanel({ balances }: { balances: BalanceView[] }) {
  const rows = (["CC", "CBTC", "USDCx"] as const).map((symbol) => {
    const match = balances.find(
      (b) =>
        b.symbol === symbol ||
        b.instrument === symbol ||
        (symbol === "CC" && (b.instrument === "Amulet" || b.symbol === "Amulet")),
    );
    return (
      match ?? {
        instrument: symbol,
        symbol,
        total: "0",
        locked: "0",
        available: "0",
      }
    );
  });

  return (
    <section className="panel panel-glass account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Trading balances</h2>
          <p className="panel-subtitle">On-ledger holdings on your app party</p>
        </div>
      </div>
      <div className="balance-grid">
        {rows.map((b) => (
          <div key={b.symbol} className="balance-card">
            <span className="balance-symbol">{b.symbol}</span>
            <span className="balance-available">{formatBalanceAmount(b.available, b.symbol)}</span>
            <span className="balance-sub">
              {formatBalanceAmount(b.total, b.symbol)} total · {formatBalanceAmount(b.locked, b.symbol)} locked
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

function PendingInboundPanel({
  appParty,
  pending,
  onDone,
}: {
  appParty: string;
  pending: PendingInboundDeposit[];
  onDone: (n: Notice) => void;
}) {
  const [busy, setBusy] = useState(false);
  if (pending.length === 0) return null;

  async function acceptAll() {
    setBusy(true);
    try {
      const result = await acceptPendingDeposits(appParty);
      if (result.accepted > 0 && result.failed.length === 0) {
        onDone({
          type: "success",
          text: `Accepted ${result.accepted} pending deposit${result.accepted === 1 ? "" : "s"}. Balances updated.`,
        });
      } else if (result.accepted > 0) {
        onDone({
          type: "error",
          text: `Accepted ${result.accepted}, but ${result.failed.length} failed. ${result.failed[0]?.error ?? "Check scan-proxy health."}`,
        });
      } else if (result.failed.length === 0) {
        // Nothing was pending. Normal: the transfer may have auto-credited via
        // the party's TransferPreapproval, or another tab accepted it first.
        // This is a no-op, not a failure — reporting it as one makes a user who
        // just moved funds think they vanished.
        onDone({
          type: "success",
          text: "No pending deposits to accept — balances are already up to date.",
        });
      } else {
        const hint = result.failed[0]?.error ?? "Accept failed";
        const scanDown = /fetch failed|ECONNREFUSED|Empty reply|scan/i.test(hint);
        onDone({
          type: "error",
          text: scanDown
            ? `Could not accept deposits: Scan registry unreachable (${hint}). Restart validator scan-proxy, then retry.`
            : `Could not accept deposits: ${hint}`,
        });
      }
    } catch (err) {
      onDone({
        type: "error",
        text: err instanceof Error ? err.message : "Accept pending deposits failed",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-glass pending-inbound account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Pending deposits</h2>
          <p className="panel-subtitle">
            Funds sent to Helvex but not yet credited — Accept to move them into trading balances
          </p>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={acceptAll}
          disabled={busy}
        >
          {busy ? "Accepting…" : `Accept all (${pending.length})`}
        </button>
      </div>
      <div className="intent-list">
        {pending.map((p) => (
          <article key={p.contractId} className="intent-card">
            <div className="intent-card-top">
              <div className="intent-amounts">
                {formatAmount(p.amount)} {p.symbol}
              </div>
              <span className="status-badge status-pending">PENDING ACCEPT</span>
            </div>
            <div className="intent-meta">
              <span title={p.sender}>From {shortPartyId(p.sender)}</span>
              {p.executeBefore && (
                <span>Expires {formatUtcDateTime(p.executeBefore)}</span>
              )}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function CurrencyPicker({
  id,
  value,
  onChange,
}: {
  id: string;
  value: Instrument;
  onChange: (next: Instrument) => void;
}) {
  return (
    <div className="field">
      <label id={`${id}-label`}>Currency</label>
      <div className="currency-picker" role="radiogroup" aria-labelledby={`${id}-label`}>
        {CURRENCIES.map((c) => (
          <button
            key={c.id}
            id={value === c.id ? id : undefined}
            type="button"
            role="radio"
            aria-checked={value === c.id}
            className={`currency-chip${value === c.id ? " is-selected" : ""}`}
            onClick={() => onChange(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function DepositPanel({
  appParty,
  loopReady,
  connecting,
  onConnect,
  transfer,
  onRefresh,
  onDone,
}: {
  appParty: string;
  loopReady: boolean;
  connecting: boolean;
  onConnect: () => Promise<void>;
  transfer: (input: {
    to: string;
    amount: string;
    instrumentId?: string;
    loopInstrument?: { instrument_id: string; instrument_admin?: string };
  }) => Promise<void>;
  onRefresh: () => Promise<void>;
  onDone: (n: Notice) => void;
}) {
  const [instrument, setInstrument] = useState<Instrument>("CC");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [awaitingLoop, setAwaitingLoop] = useState(false);
  const [depositTo, setDepositTo] = useState<string | null>(null);
  const loop = useLoopHoldings(loopReady);
  const label = currencyLabel(instrument);
  const unlocked = loop.holdings ? unlockedForSymbol(loop.holdings, instrument) : null;
  const overLoop = unlocked != null && exceedsAvailable(amount, unlocked);
  const loopBalanceError = overLoop
    ? `Amount is above the Loop balance of ${formatBalanceAmount(unlocked, label)} ${label}.`
    : loop.error;

  async function submit() {
    if (!isValidAmount(amount)) {
      onDone({ type: "error", text: "Enter a valid amount greater than zero." });
      return;
    }
    setBusy(true);
    try {
      const sendAmount = normalizeAmount(amount);
      let freshUnlocked: string;
      try {
        freshUnlocked = unlockedForSymbol(await loop.refresh(), instrument);
      } catch (err) {
        onDone({
          type: "error",
          text: err instanceof Error ? err.message : "Couldn't read your Loop balance.",
        });
        return;
      }
      if (exceedsAvailable(sendAmount, freshUnlocked)) {
        onDone({
          type: "error",
          text: `Amount is above the Loop balance of ${formatBalanceAmount(freshUnlocked, label)} ${label}.`,
        });
        return;
      }
      const { deposit, depositTo: to, loopInstrument } = await prepareDeposit(appParty, {
        instrument,
        amount: sendAmount,
        idempotencyKey: newIdempotencyKey(),
      });
      setDepositTo(to);
      setAwaitingLoop(true);
      try {
        await transfer({ to, amount: sendAmount, instrumentId: instrument, loopInstrument });
        onDone({
          type: "success",
          text: "Deposit submitted from Loop. Funds are accepted automatically and usually appear in your trading balance within ~30 seconds.",
        });
        setAmount("");
        // The inbound sweep credits shortly after Loop settles — refresh so the
        // balance shows up without the user hunting for a refresh button.
        setTimeout(() => void onRefresh(), 12_000);
        setTimeout(() => void onRefresh(), 40_000);
      } catch (err) {
        // The row was written by prepare, before Loop signed anything. Retire it
        // so reconciliation cannot later credit a transfer that never happened.
        // Best-effort: the deposit error is what the user needs to see.
        await abandonDeposit(appParty, deposit.id).catch(() => {});
        onDone({
          type: "error",
          text: isDemoMode()
            ? "Deposit needs Loop approval — open the Loop popup and confirm the transfer."
            : err instanceof Error
              ? `Loop transfer failed: ${err.message}. You can also send ${sendAmount} ${instrument} from the Loop app to your trading party (address below).`
              : "Loop transfer failed.",
        });
      }
    } catch (err) {
      onDone({
        type: "error",
        text: isDemoMode()
          ? "Deposit unavailable — connect Loop and try again."
          : err instanceof Error
            ? err.message
            : "Deposit failed",
      });
    } finally {
      setBusy(false);
      setAwaitingLoop(false);
    }
  }

  return (
    <section className="panel panel-glass fund-ops-card account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Deposit</h2>
          <p className="panel-subtitle">Loop wallet → Helvex trading party</p>
        </div>
      </div>
      <div className="fund-ops-fields">
        <CurrencyPicker id="dep-instrument" value={instrument} onChange={setInstrument} />
        <div className="field">
          <label htmlFor="dep-amount">Amount ({currencyLabel(instrument)})</label>
          <input
            id="dep-amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.0"
            className="input-mono"
          />
          {loopReady && (
            <div className="fund-max-row">
              <span>
                Max available in Loop:{" "}
                {unlocked == null ? "…" : `${formatBalanceAmount(unlocked, label)} ${label}`}
              </span>
              <button
                type="button"
                className="fund-max-btn"
                onClick={() => unlocked && setAmount(unlocked)}
                disabled={busy || unlocked == null || !isValidAmount(unlocked)}
              >
                Use max
              </button>
            </div>
          )}
          {loopReady && loopBalanceError && (
            <div className="alert alert-error" role="alert">
              {loopBalanceError}
            </div>
          )}
        </div>
      </div>
      {loopReady ? (
        <button
          type="button"
          className="btn btn-primary fund-ops-btn"
          onClick={submit}
          disabled={
            busy ||
            !isValidAmount(amount) ||
            overLoop ||
            loop.loading ||
            unlocked == null ||
            Boolean(loop.error)
          }
        >
          {busy ? (
            <>
              <span className="spinner" />
              {awaitingLoop ? " Waiting for Loop approval…" : " Preparing…"}
            </>
          ) : (
            "Deposit from Loop"
          )}
        </button>
      ) : (
        <button
          type="button"
          className="btn btn-primary fund-ops-btn"
          onClick={() => void onConnect()}
          disabled={connecting}
        >
          {connecting ? "Connecting…" : "Connect Loop Wallet to deposit"}
        </button>
      )}
      {awaitingLoop && (
        <div className="alert alert-info">
          <strong>Go to your Loop wallet and approve the transaction.</strong>{" "}
          <a href={loopWalletUrl()} target="_blank" rel="noreferrer">
            Open Loop
          </a>{" "}
          and approve the pending transfer to complete your deposit. Your balance updates here
          automatically once it settles.
        </div>
      )}
      {!isDemoMode() && (
        <p className="fund-ops-meta" title={depositTo ?? appParty}>
          <span>Or send from the Loop app to</span>
          <code>{shortPartyId(depositTo ?? appParty)}</code>
          <CopyButton value={depositTo ?? appParty} label="Copy address" />
        </p>
      )}
    </section>
  );
}

function WithdrawPanel({
  appParty,
  balances,
  destination,
  connecting,
  onConnect,
  onDone,
}: {
  appParty: string;
  balances: BalanceView[];
  destination: string | null;
  connecting: boolean;
  onConnect: () => Promise<void>;
  onDone: (n: Notice) => void;
}) {
  const [instrument, setInstrument] = useState<Instrument>("CC");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const available = balanceFor(balances, instrument);
  const label = currencyLabel(instrument);
  const overAvailable = exceedsAvailable(amount, available);
  const balanceError = overAvailable
    ? `Amount is above the available balance of ${formatBalanceAmount(available, label)} ${label}.`
    : null;

  function openConfirm() {
    if (!isValidAmount(amount)) {
      onDone({ type: "error", text: "Enter a valid amount greater than zero." });
      return;
    }
    if (exceedsAvailable(amount, available)) return;
    if (!destination) {
      onDone({
        type: "error",
        text: "No linked Loop party yet — connect your Loop wallet first so we know where to send funds.",
      });
      return;
    }
    setConfirming(true);
  }

  async function submit() {
    if (!destination || !isValidAmount(amount) || exceedsAvailable(amount, available)) return;
    setBusy(true);
    try {
      const result = await requestWithdrawal(appParty, {
        instrument,
        amount: normalizeAmount(amount),
        idempotencyKey: newIdempotencyKey(),
      });
      if (result.command) await signOneCommand(appParty, result.command);
      onDone({
        type: "success",
        text: result.command
          ? `Withdrawal of ${normalizeAmount(amount)} ${label} signed. Funds return to your Loop wallet.`
          : `Withdrawal of ${normalizeAmount(amount)} ${label} requested. Funds return to your Loop wallet.`,
      });
      setAmount("");
      setConfirming(false);
    } catch (err) {
      onDone({
        type: "error",
        text: isDemoMode()
          ? "Withdrawal unavailable right now — check balance and try again."
          : err instanceof Error
            ? err.message
            : "Withdrawal failed",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-glass fund-ops-card account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Withdraw</h2>
          <p className="panel-subtitle">Helvex trading party → Loop wallet</p>
        </div>
      </div>
      <div className="fund-ops-fields">
        <CurrencyPicker id="wd-instrument" value={instrument} onChange={setInstrument} />
        <div className="field">
          <label htmlFor="wd-amount">Amount ({label})</label>
          <input
            id="wd-amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.0"
            className="input-mono"
          />
          <div className="fund-max-row">
            <span>
              Max available: {formatBalanceAmount(available, label)} {label}
            </span>
            <button
              type="button"
              className="fund-max-btn"
              onClick={() => setAmount(available)}
              disabled={busy || !isValidAmount(available)}
            >
              Use max
            </button>
          </div>
          {balanceError && (
            <div className="alert alert-error" role="alert">
              {balanceError}
            </div>
          )}
        </div>
      </div>
      {destination ? (
        <button
          type="button"
          className="btn btn-primary fund-ops-btn"
          onClick={openConfirm}
          disabled={busy || !isValidAmount(amount) || overAvailable}
        >
          {busy ? <span className="spinner" /> : "Request withdrawal"}
        </button>
      ) : (
        <button
          type="button"
          className="btn btn-primary fund-ops-btn"
          onClick={() => void onConnect()}
          disabled={connecting}
        >
          {connecting ? "Connecting…" : "Connect Loop Wallet to withdraw"}
        </button>
      )}
      <p className="fund-ops-meta" title={destination ?? undefined}>
        <span>To Loop (locked)</span>
        <code>{destination ? shortPartyId(destination) : "No linked Loop party yet"}</code>
      </p>
      {confirming && destination &&
        createPortal(
          <div
            className="fund-confirm-backdrop"
            role="presentation"
            onClick={() => {
              if (!busy) setConfirming(false);
            }}
          >
            <div
              className="fund-confirm"
              role="dialog"
              aria-modal="true"
              aria-labelledby="wd-confirm-title"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 id="wd-confirm-title">Confirm withdrawal</h3>
              <p>
                Confirm that you want to withdraw{" "}
                <strong>
                  {normalizeAmount(amount)} {label}
                </strong>
                .
              </p>
              <p>This amount will be transferred to this Loop wallet address:</p>
              <code className="fund-confirm-address">{destination}</code>
              <div className="fund-confirm-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setConfirming(false)}
                  disabled={busy}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void submit()}
                  disabled={busy || overAvailable}
                >
                  {busy ? <span className="spinner" /> : "Confirm withdrawal"}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
}

function SendPanel({
  appParty,
  onDone,
}: {
  appParty: string;
  onDone: (n: Notice) => void;
}) {
  const [recipientEmail, setRecipientEmail] = useState("");
  const [instrument, setInstrument] = useState<Instrument>("CC");
  const [amount, setAmount] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!recipientEmail) {
      onDone({ type: "error", text: "Enter a recipient email." });
      return;
    }
    if (!isValidAmount(amount)) {
      onDone({ type: "error", text: "Enter a valid amount greater than zero." });
      return;
    }
    if (!confirmPassword) {
      onDone({ type: "error", text: "Enter your password to authorize this transfer." });
      return;
    }
    setBusy(true);
    try {
      const result = await sendTransfer(appParty, {
        recipientEmail: recipientEmail.trim().toLowerCase(),
        instrument,
        amount: normalizeAmount(amount),
        idempotencyKey: newIdempotencyKey(),
        confirmPassword,
      });
      if (result.command) await signOneCommand(appParty, result.command);
      onDone({
        type: "success",
        text: result.command
          ? `Signed the transfer of ${amount} ${instrument} to ${recipientEmail}.`
          : `Sent ${amount} ${instrument} to ${recipientEmail}.`,
      });
      setAmount("");
      setRecipientEmail("");
      setConfirmPassword("");
    } catch (err) {
      onDone({ type: "error", text: err instanceof Error ? err.message : "Transfer failed" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-glass account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Send to a user</h2>
          <p className="panel-subtitle">
            Instant transfer to another Helvex account. You must confirm with your password.
          </p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="xfer-email">Recipient email</label>
        <input
          id="xfer-email"
          type="email"
          value={recipientEmail}
          onChange={(e) => setRecipientEmail(e.target.value)}
          placeholder="recipient@example.com"
        />
      </div>
      <div className="grid-2">
        <div className="field">
          <label htmlFor="xfer-instrument">Token</label>
          <select
            id="xfer-instrument"
            value={instrument}
            onChange={(e) => setInstrument(e.target.value as Instrument)}
          >
            {INSTRUMENTS.map((i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="xfer-amount">Amount</label>
          <input
            id="xfer-amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0.0"
            className="input-mono"
          />
        </div>
      </div>
      <div className="field">
        <label htmlFor="xfer-password">Confirm with your password</label>
        <input
          id="xfer-password"
          type="password"
          autoComplete="current-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          placeholder="Your Helvex password"
        />
      </div>
      <button
        type="button"
        className="btn btn-primary"
        onClick={submit}
        disabled={busy || !isValidAmount(amount) || !recipientEmail || !confirmPassword}
      >
        {busy ? <span className="spinner" /> : "Send"}
      </button>
      <p className="field-hint">
        Only you can send from this account. Helvex never accepts a sender party ID from the
        browser. Daily limits apply based on your KYC tier.
      </p>
    </section>
  );
}

function ChangePasswordPanel({ onDone }: { onDone: (n: Notice) => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (newPassword.length < 8) {
      onDone({ type: "error", text: "New password must be at least 8 characters." });
      return;
    }
    if (newPassword !== confirm) {
      onDone({ type: "error", text: "New passwords do not match." });
      return;
    }
    setBusy(true);
    try {
      await changePassword({ currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirm("");
      onDone({ type: "success", text: "Password updated. Only you can change it." });
    } catch (err) {
      onDone({ type: "error", text: err instanceof Error ? err.message : "Password change failed" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel panel-glass account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Change password</h2>
          <p className="panel-subtitle">Requires your current password. Operators cannot reset it.</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="pw-current">Current password</label>
        <input
          id="pw-current"
          type="password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
        />
      </div>
      <div className="grid-2">
        <div className="field">
          <label htmlFor="pw-new">New password</label>
          <input
            id="pw-new"
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="pw-confirm">Confirm new</label>
          <input
            id="pw-confirm"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </div>
      </div>
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => void submit()}
        disabled={busy || !currentPassword || !newPassword}
      >
        {busy ? <span className="spinner" /> : "Update password"}
      </button>
    </section>
  );
}

function TransfersHistory({ transfers }: { transfers: TransferView[] }) {
  const visible = transfers.filter((t) => t.status !== "FAILED").slice(0, 10);
  if (visible.length === 0) return null;
  return (
    <section className="panel panel-glass account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Recent transfers</h2>
          <p className="panel-subtitle">{visible.length} total</p>
        </div>
      </div>
      <div className="intent-list">
        {visible.map((t) => {
          const counterparty = t.direction === "OUT" ? t.recipientAppParty : t.senderAppParty;
          return (
            <article key={t.id} className="intent-card">
              <div className="intent-card-top">
                <div className="intent-amounts">
                  {t.direction === "OUT" ? "−" : "+"}
                  {formatAmount(t.amount)} {t.instrument}
                </div>
                <span className={`status-badge status-${t.status.toLowerCase()}`}>{t.status}</span>
              </div>
              <div className="intent-meta">
                <span>{t.direction === "OUT" ? "To" : "From"}</span>
                <span className="intent-id" title={counterparty ?? ""}>
                  {counterparty ? `${counterparty.slice(0, 16)}…` : "—"}
                </span>
                <span>{formatUtcDateTime(t.createdAt)}</span>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function WithdrawalsHistory({
  withdrawals,
  appParty,
  external,
  onSigned,
  onDone,
}: {
  withdrawals: WithdrawalView[];
  appParty: string | null;
  external: boolean;
  onSigned: () => Promise<void>;
  onDone: (n: Notice) => void;
}) {
  const [signingId, setSigningId] = useState<string | null>(null);
  const visible = withdrawals.filter((w) => w.status !== "FAILED").slice(0, 10);
  if (visible.length === 0) return null;

  async function signApproved(id: string) {
    if (!appParty) return;
    setSigningId(id);
    try {
      const prepared = await prepareWithdrawal(appParty, id);
      if (!prepared.command) throw new Error("This withdrawal is not ready to sign.");
      await signOneCommand(appParty, prepared.command);
      onDone({ type: "success", text: "Withdrawal signed. Funds return to your Loop wallet." });
      await onSigned();
    } catch (err) {
      onDone({ type: "error", text: err instanceof Error ? err.message : "Could not sign the withdrawal" });
    } finally {
      setSigningId(null);
    }
  }

  return (
    <section className="panel panel-glass account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Recent withdrawals</h2>
          <p className="panel-subtitle">{visible.length} total · destination-locked</p>
        </div>
      </div>
      <div className="intent-list">
        {visible.map((w) => (
          <article key={w.id} className="intent-card">
            <div className="intent-card-top">
              <div className="intent-amounts">
                −{formatAmount(w.amount)} {w.instrument}
              </div>
              <span className={`status-badge status-${w.status.toLowerCase()}`}>{w.status}</span>
            </div>
            <div className="intent-meta">
              <span>To</span>
              <span className="intent-id" title={w.destLoopParty ?? ""}>
                {w.destLoopParty ? `${w.destLoopParty.slice(0, 16)}…` : "—"}
              </span>
              <span>{formatUtcDateTime(w.createdAt)}</span>
              {external && w.status === "APPROVED" && appParty && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={signingId === w.id}
                  onClick={() => void signApproved(w.id)}
                >
                  {signingId === w.id ? "Signing…" : "Sign"}
                </button>
              )}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function DepositsHistory({ deposits }: { deposits: DepositView[] }) {
  const visible = deposits.filter((d) => d.status !== "FAILED").slice(0, 10);
  if (visible.length === 0) return null;
  return (
    <section className="panel panel-glass account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">Recent deposits</h2>
          <p className="panel-subtitle">{visible.length} total</p>
        </div>
      </div>
      <div className="intent-list">
        {visible.map((d) => (
          <article key={d.id} className="intent-card">
            <div className="intent-card-top">
              <div className="intent-amounts">
                {formatAmount(d.amount)} {d.instrument}
              </div>
              <span className={`status-badge status-${d.status.toLowerCase()}`}>{d.status}</span>
            </div>
            <div className="intent-meta">
              <span>{formatUtcDateTime(d.createdAt)}</span>
              {d.ledgerTxId && (
                <span className="intent-id" title={d.ledgerTxId}>
                  {d.ledgerTxId.slice(0, 10)}…
                </span>
              )}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function ApiKeysPanel({
  appParty,
  keys,
  onChanged,
  setNotice,
}: {
  appParty: string;
  keys: ApiKeyView[];
  onChanged: () => Promise<void>;
  setNotice: (n: Notice) => void;
}) {
  const [label, setLabel] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<ApiKeyScope[]>(["read", "maker"]);
  const [marketMaker, setMarketMaker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ keyId: string; secret: string } | null>(null);

  function toggleScope(scope: ApiKeyScope) {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  }

  async function create() {
    if (selectedScopes.length === 0) {
      setNotice({ type: "error", text: "Select at least one scope." });
      return;
    }
    setBusy(true);
    setCreated(null);
    try {
      const res = await createApiKey(appParty, {
        label: label || undefined,
        scopes: selectedScopes,
        rateTier: marketMaker ? "market_maker" : "default",
      });
      setCreated({ keyId: res.keyId, secret: res.secret });
      setLabel("");
      await onChanged();
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Key creation failed" });
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    try {
      await revokeApiKey(appParty, id);
      await onChanged();
      setNotice({ type: "success", text: "API key revoked." });
    } catch (err) {
      setNotice({ type: "error", text: err instanceof Error ? err.message : "Revoke failed" });
    }
  }

  return (
    <section className="panel panel-glass account-section">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">API keys</h2>
          <p className="panel-subtitle">For bots & market makers (HMAC-signed)</p>
        </div>
      </div>

      <div className="field">
        <label htmlFor="key-label">Label</label>
        <input
          id="key-label"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Trading bot v1"
        />
      </div>

      <div className="field">
        <label>Scopes</label>
        <div className="scope-row">
          {SCOPES.map((s) => (
            <label key={s} className="chip-checkbox">
              <input
                type="checkbox"
                checked={selectedScopes.includes(s)}
                onChange={() => toggleScope(s)}
              />
              <span>{s}</span>
            </label>
          ))}
        </div>
      </div>

      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={marketMaker}
          onChange={(e) => setMarketMaker(e.target.checked)}
        />
        <span>Market-maker rate tier (higher limits)</span>
      </label>

      <button type="button" className="btn btn-primary" onClick={create} disabled={busy}>
        {busy ? <span className="spinner" /> : "Create API key"}
      </button>

      {created && (
        <div className="alert alert-success">
          <strong>Save this secret now — it is shown only once.</strong>
          <div className="key-reveal">
            <div>
              <span className="account-id-label">Key ID</span>
              <span className="input-mono">{created.keyId}</span>
            </div>
            <div>
              <span className="account-id-label">Secret</span>
              <span className="input-mono">{created.secret}</span>
            </div>
          </div>
        </div>
      )}

      {keys.length > 0 && (
        <div className="intent-list" style={{ marginTop: "1rem" }}>
          {keys.map((k) => (
            <article key={k.id} className="intent-card">
              <div className="intent-card-top">
                <div>
                  <div className="intent-amounts">{k.label ?? k.keyId}</div>
                  <div className="field-hint">
                    {k.scopes.join(", ")} · {k.rateTier ?? "default"}
                  </div>
                </div>
                {k.active ? (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => revoke(k.id)}>
                    Revoke
                  </button>
                ) : (
                  <span className="status-badge">Revoked</span>
                )}
              </div>
              <div className="intent-meta">
                <span className="input-mono">{k.keyId}</span>
                <span>
                  {k.lastUsedAt ? `Used ${formatUtcDate(k.lastUsedAt)}` : "Never used"}
                </span>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
