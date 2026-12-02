import { completeExternalAccount, onboardAccount, startExternalAccount, type TradingAccountView } from "./api";
import { loadOrCreatePartyKey, signPreparedHash } from "./wallet/party-key";

export async function activateTradingAccount(
  email: string,
  loopPartyId?: string,
  password?: string,
): Promise<{ account: TradingAccountView; secretOnce?: string }> {
  let secretOnce: string | undefined;
  try {
    const key = await loadOrCreatePartyKey();
    secretOnce = key.secretPkcs8;
    const started = await startExternalAccount(email, key.publicKeySpki);
    const signature = await signPreparedHash(started.multiHash);
    const provided = password?.trim();
    try {
      const { account } = await completeExternalAccount(email, {
        onboardingId: started.onboardingId,
        signature,
        ...(provided ? { password: provided } : {}),
      });
      return { account, secretOnce };
    } catch (err) {
      if (!(err instanceof Error) || !/password/i.test(err.message)) throw err;
      if (!provided) {
        throw new Error("Enter your account password to move the existing balance.");
      }
      throw err;
    }
  } catch (err) {
    if (err instanceof Error && /cannot host a user-signed|JSON API/i.test(err.message)) {
      const { account } = await onboardAccount(email, loopPartyId);
      return { account };
    }
    const message = err instanceof Error ? err.message : "Activation failed";
    if (/^Internal server error$/i.test(message)) {
      throw new Error(
        secretOnce
          ? "The key is saved in this browser, but the network could not finish creating the trading party. Try again."
          : "The network could not finish creating the trading party. Try again.",
      );
    }
    if (secretOnce) {
      throw new Error(`${message} The key is saved in this browser.`);
    }
    throw err;
  }
}
