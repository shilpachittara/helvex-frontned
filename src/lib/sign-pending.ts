import {
  executePartyCommand,
  reportLoopSubmission,
  type PendingCommandView,
} from "./api";
import { signPreparedHash } from "./wallet/party-key";

export function commandLabel(kind: string): string {
  switch (kind) {
    case "lock":
      return "Sign the lock for this order";
    case "sell-allocation":
      return "Sign the sell to the solver";
    case "buy-allocation":
      return "Sign the buy allocation";
    case "transfer":
      return "Sign this transfer";
    case "refund":
      return "Sign the refund of this order";
    case "loop-lock":
      return "Submit this order in Loop";
    case "loop-sell":
      return "Submit the sell in Loop";
    case "loop-buy":
      return "Submit the buy in Loop";
    case "loop-refund":
      return "Cancel this order in Loop";
    case "settle":
      return "Sign the exchange";
    case "release":
      return "Sign to return the locked coins";
    case "fill-authorization":
      return "Sign to authorize this fill";
    default:
      return "Sign this step";
  }
}

/** Sign or submit the one command the user just confirmed. Never walks the queue. */
export async function signOneCommand(
  appParty: string,
  command: PendingCommandView,
  submitLoop?: (
    command: NonNullable<PendingCommandView["loopCommands"]>,
  ) => Promise<{ updateId: string; contractId: string }>,
): Promise<void> {
  if (command.preparedTransactionHash) {
    const signature = await signPreparedHash(command.preparedTransactionHash);
    await executePartyCommand(appParty, command.id, signature);
    return;
  }
  if (command.loopCommands && submitLoop) {
    const submitted = await submitLoop(command.loopCommands);
    await reportLoopSubmission(appParty, command.id, submitted);
    return;
  }
  throw new Error("This step has nothing to sign.");
}
