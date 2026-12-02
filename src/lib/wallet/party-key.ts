/**
 * The trading-party key lives in this browser (and can be copied once for an
 * API bot). The server stores the public key only.
 */
const STORAGE_KEY = "helvex.partyKey.v1";

function bytesToB64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function b64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function b64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  return b64ToBytes(value.replace(/-/g, "+").replace(/_/g, "/") + pad);
}

/** SPKI of an Ed25519 private key. Exporting SPKI from the private key itself is rejected. */
async function publicKeySpki(privateKey: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  if (!jwk.x) throw new Error("This trading key cannot be read on this device.");
  const raw = b64UrlToBytes(jwk.x);
  if (raw.length !== 32) throw new Error("This trading key cannot be read on this device.");
  const spki = new Uint8Array(12 + raw.length);
  spki.set([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
  spki.set(raw, 12);
  return spki;
}

/**
 * Same rule as the API. A base64 Canton hash is signed raw when it is 32
 * bytes, or 34 bytes starting with the `1220` multihash prefix. Otherwise UTF-8.
 */
export function preparedHashBytes(hash: string): Uint8Array<ArrayBuffer> {
  const text = hash.trim();
  try {
    const decoded = b64ToBytes(text);
    const recoded = bytesToB64(decoded).replace(/=+$/, "");
    const cantonHash =
      recoded === text.replace(/=+$/, "") &&
      (decoded.length === 32 ||
        (decoded.length === 34 && decoded[0] === 0x12 && decoded[1] === 0x20));
    if (cantonHash) return decoded;
  } catch {
    /* sign the string itself */
  }
  return new TextEncoder().encode(text);
}

export async function loadOrCreatePartyKey(): Promise<{
  publicKeySpki: string;
  created: boolean;
  /** Present only the first time the key is created. Show it once. */
  secretPkcs8?: string;
}> {
  const existing = window.localStorage.getItem(STORAGE_KEY);
  if (existing) {
    const key = await crypto.subtle.importKey("pkcs8", b64ToBytes(existing), { name: "Ed25519" }, true, [
      "sign",
    ]);
    const spki = await publicKeySpki(key);
    return { publicKeySpki: bytesToB64(spki), created: false };
  }
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const secretPkcs8 = bytesToB64(pkcs8);
  window.localStorage.setItem(STORAGE_KEY, secretPkcs8);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  return { publicKeySpki: bytesToB64(spki), created: true, secretPkcs8 };
}

export async function signUtf8(message: string): Promise<string> {
  const secret = window.localStorage.getItem(STORAGE_KEY);
  if (!secret) {
    throw new Error("No trading key on this browser. Activate the account on this device.");
  }
  const key = await crypto.subtle.importKey("pkcs8", b64ToBytes(secret), { name: "Ed25519" }, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(message));
  return bytesToB64(new Uint8Array(signature));
}

export async function signPreparedHash(hash: string): Promise<string> {
  const secret = window.localStorage.getItem(STORAGE_KEY);
  if (!secret) {
    throw new Error("No trading key on this browser. Activate the account on this device.");
  }
  const key = await crypto.subtle.importKey("pkcs8", b64ToBytes(secret), { name: "Ed25519" }, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, preparedHashBytes(hash));
  return bytesToB64(new Uint8Array(signature));
}

export function readPartyKey(): string | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY)?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

export function hasPartyKey(): boolean {
  return Boolean(readPartyKey());
}
