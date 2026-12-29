import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign, type ECDH } from "node:crypto";

// Web Push as phones expect it: RFC 8291 encryption, so Google and Apple carry a message they cannot
// read, and an RFC 8292 signature saying it came from BillDesk.
export type PushPhone = { endpoint: string; p256dh: string; auth: string };
export type PushMessage = { title: string; body: string; tag: string; bill?: string };

const bytes = (value: string) => Buffer.from(value, "base64url");
const hkdf = (salt: Buffer, key: Buffer, info: Buffer | string, length: number) => Buffer.from(hkdfSync("sha256", key, salt, info, length));

export function encryptPush(text: string, phone: Pick<PushPhone, "p256dh" | "auth">, salt = randomBytes(16), own?: ECDH) {
  const sender = own ?? createECDH("prime256v1");
  if (!own) sender.generateKeys();
  const theirs = bytes(phone.p256dh), ours = sender.getPublicKey();
  const key = hkdf(bytes(phone.auth), sender.computeSecret(theirs), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
  const cipher = createCipheriv("aes-128-gcm", hkdf(salt, key, "Content-Encoding: aes128gcm\0", 16), hkdf(salt, key, "Content-Encoding: nonce\0", 12));
  const size = Buffer.alloc(4); size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([ours.length]), ours, cipher.update(text, "utf8"), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

// The signing key comes from a secret the server already holds, so there is no second one to set up.
// If that secret ever changes, each phone picks up the new key the next time BillDesk opens on it.
export function pushKey(secret: string | undefined) {
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error("Notifications are not configured");
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(hkdf(Buffer.alloc(0), Buffer.from(secret), "billdesk-web-push-v1", 32));
  return pair;
}
export function pushSignature(endpoint: string, subject: string, pair: ECDH, now = Date.now()) {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject });
  const pub = pair.getPublicKey(), pad = (b: Buffer) => Buffer.concat([Buffer.alloc(32 - b.length), b]);
  const key = createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url"), d: pad(pair.getPrivateKey()).toString("base64url") } });
  return `vapid t=${unsigned}.${sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}, k=${pub.toString("base64url")}`;
}

// The address comes from the browser, so only the real phone and browser services are ever contacted.
const services = ["googleapis.com", "google.com", "push.apple.com", "push.services.mozilla.com", "notify.windows.com"];
export function normalizePhone(value: unknown): PushPhone {
  const v = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  const endpoint = v?.endpoint, p256dh = v?.keys?.p256dh, auth = v?.keys?.auth;
  if (typeof endpoint !== "string" || endpoint.length > 1000 || typeof p256dh !== "string" || typeof auth !== "string") throw new Error("Invalid notification details");
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new Error("Invalid notification details"); }
  if (url.protocol !== "https:" || url.port || url.username || !services.some(s => url.hostname.endsWith("." + s))) throw new Error("This browser's notification service is not supported");
  if (bytes(p256dh).length !== 65 || bytes(p256dh)[0] !== 4 || bytes(auth).length !== 16) throw new Error("Invalid notification details");
  return { endpoint, p256dh, auth };
}

// "gone" means the phone turned notifications off or removed BillDesk, so it should be forgotten.
export async function sendPush(phone: PushPhone, message: PushMessage, pair: ECDH, subject: string, post: typeof fetch = fetch): Promise<"sent" | "gone" | "failed"> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await post(phone.endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8000), body: new Uint8Array(encryptPush(JSON.stringify(message), phone)),
        // Topic: a newer message about the same request replaces one still waiting for the phone.
        headers: { Authorization: pushSignature(phone.endpoint, subject, pair), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: "high", Topic: message.tag.replaceAll("-", "").slice(0, 32) },
      });
      if (response.ok) return "sent";
      if (response.status === 404 || response.status === 410) return "gone";
      if (response.status !== 429 && response.status < 500) { console.error("Notification refused:", new URL(phone.endpoint).hostname, response.status); return "failed"; }
    } catch (error) { if (attempt) console.error("Notification not sent:", new URL(phone.endpoint).hostname, error instanceof Error ? error.name : "error"); }
  }
  return "failed";
}
