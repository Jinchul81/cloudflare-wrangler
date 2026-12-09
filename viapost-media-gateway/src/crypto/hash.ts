// HMAC-SHA256 / SHA-256 helpers (WebCrypto). All inputs are UTF-8 strings or raw bytes.

export function assertSecret(secret: string, name: string): void {
  if (typeof secret !== "string" || new TextEncoder().encode(secret).byteLength < 32) {
    throw new Error(`${name} must contain at least 32 bytes`);
  }
}

export async function hmacBytes(secret: string, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return new Uint8Array(sig);
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  return bytesToHex(await hmacBytes(secret, new TextEncoder().encode(message)));
}

/** HMAC-SHA256 keyed by a raw key string over domain-separated prefixed UTF-8: HMAC(key, prefix || utf8). */
export async function hmacPrefixedHex(key: string, prefix: string, value: string): Promise<string> {
  const enc = new TextEncoder();
  const p = enc.encode(prefix);
  const v = enc.encode(value);
  const buf = new Uint8Array(p.length + v.length);
  buf.set(p, 0);
  buf.set(v, p.length);
  return bytesToHex(await hmacBytes(key, buf));
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

export async function sha256OfText(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]*$/.test(hex) || hex.length % 2 !== 0) throw new Error("Invalid hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}
