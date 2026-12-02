import { completeExternalAccount, onboardAccount, startExternalAccount, type TradingAccountView } from "./api";
import { loadOrCreatePartyKey, signPreparedHash } from "./wallet/party-key";

export async function activateTradingAccount(
  email: string,
  loopPartyId?: string,
): Promise<{ account: TradingAccountView; secretOnce?: string }> {
  let secretOnce: string | undefined;
  try {
    const key = await loadOrCreatePartyKey();
    secretOnce = key.secretPkcs8;
    const started = await startExternalAccount(email, key.publicKeySpki);
    const signature = await signPreparedHash(started.multiHash);
    try {
      const { account } = await completeExternalAccount(email, {
        onboardingId: started.onboardingId,
        signature,
      });
      return { account, secretOnce };
    } catch (err) {
      if (!(err instanceof Error) || !/password/i.test(err.message)) throw err;
      const password =
        window.prompt("Enter your password to move the existing balance to your trading key.") ?? "";
      const { account } = await completeExternalAccount(email, {
        onboardingId: started.onboardingId,
        signature,
        password,
      });
      return { account, secretOnce };
    }
  } catch (err) {
    if (err instanceof Error && /cannot host a user-signed|JSON API/i.test(err.message)) {
      const { account } = await onboardAccount(email, loopPartyId);
      return { account };
    }
    const message = err instanceof Error ? err.message : "Activation failed";
    if (secretOnce && !message.includes(secretOnce)) {
      throw new Error(
        `${message} Save this trading key; it was just created and will not be shown again: ${secretOnce}`,
      );
    }
    throw err;
  }
}
