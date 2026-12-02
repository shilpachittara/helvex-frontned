"use client";

import { useState } from "react";

function maskKey(value: string): string {
  const clean = value.replace(/\s+/g, "");
  if (clean.length <= 10) return "•".repeat(Math.max(clean.length, 8));
  return `${clean.slice(0, 4)}   ••••••••   ${clean.slice(-4)}`;
}

function CopyKeyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-secondary trading-key-action"
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        });
      }}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export function TradingKeyBody({
  tradingKey,
  passwordId,
  password,
  onPasswordChange,
  onCreate,
  creating,
  showSetup,
  missing,
  finish = false,
}: {
  tradingKey: string | null;
  passwordId: string;
  password: string;
  onPasswordChange: (value: string) => void;
  onCreate: () => void;
  creating: boolean;
  showSetup: boolean;
  missing: boolean;
  /** Key is already in this browser, but the balance has not moved onto it. */
  finish?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);

  const keyCard = tradingKey ? (
    <div className="trading-key-card">
      <p className="trading-key-lead">
        {finish
          ? "This key is already saved in this browser. The balance has not moved onto it yet."
          : "This key signs trades from this browser. It stays hidden until you show it."}
      </p>
      <div className="trading-key-well">
        {revealed ? (
          <code className="trading-key-secret">{tradingKey}</code>
        ) : (
          <span className="trading-key-mask" aria-label="Trading key hidden">
            {maskKey(tradingKey)}
          </span>
        )}
        <div className="trading-key-actions">
          <button
            type="button"
            className="btn btn-ghost trading-key-action"
            onClick={() => setRevealed((open) => !open)}
            aria-pressed={revealed}
          >
            {revealed ? "Hide" : "Show"}
          </button>
          <CopyKeyButton value={tradingKey} />
        </div>
      </div>
      <p className="trading-key-foot">
        {revealed
          ? "Anyone with this key can sign trades for this account."
          : "Saved on this device."}
      </p>
    </div>
  ) : null;

  if (tradingKey && !finish) return keyCard;

  if (missing) {
    return (
      <div className="trading-key-missing">
        <span className="trading-key-pill trading-key-pill-warn">Not on this device</span>
        <p>This account already has a trading key. It lives in the browser that created it.</p>
      </div>
    );
  }

  if (!showSetup && !finish) return null;

  return (
    <>
      {keyCard}
      <form
        className="trading-key-setup"
        onSubmit={(event) => {
          event.preventDefault();
          if (!creating && password.trim()) onCreate();
        }}
      >
        <p className="trading-key-lead">
          {finish
            ? "Enter your password to move the existing balance onto this key. A second key is not needed."
            : "Confirm your password to move the existing balance onto a key only this browser holds."}
        </p>
        <label htmlFor={passwordId}>Password</label>
        <input
          id={passwordId}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => onPasswordChange(event.target.value)}
          placeholder="Your Helvex password"
        />
        <button
          type="submit"
          className="btn btn-primary btn-glow"
          disabled={creating || !password.trim()}
        >
          {creating ? (finish ? "Moving…" : "Creating…") : finish ? "Move balance to this key" : "Create trading key"}
        </button>
      </form>
    </>
  );
}
