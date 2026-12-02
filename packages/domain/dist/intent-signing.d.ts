import type { CanonicalIntentPayload } from "./types.js";
/** Stable JSON serialization for signing and verification. */
export declare function canonicalizeIntentPayload(payload: CanonicalIntentPayload): string;
export declare function hashIntentPayload(payload: CanonicalIntentPayload): string;
/**
 * Bytes the Loop wallet signs to prove it controls `cantonPartyId` before that
 * party can be stored as the withdrawal destination. Email is lower-cased so
 * the browser and the API hash the same string.
 */
export declare function loopLinkChallenge(email: string, cantonPartyId: string): string;
export declare function toCanonicalPayload(input: {
    intentId: string;
    maker: string;
    pair: CanonicalIntentPayload["pair"];
    sellAmount: string;
    minBuyAmount: string;
    deadline: string;
    nonce: number;
}): CanonicalIntentPayload;
//# sourceMappingURL=intent-signing.d.ts.map