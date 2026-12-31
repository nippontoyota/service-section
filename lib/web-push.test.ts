import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import test from "node:test";
import { cancellationMessage, decisionMessage, leftMessage, paidMessage, reminderMessage, requestMessage } from "./notify";
import { encryptPush, normalizePhone, pushKey, pushSignature, sendPush, type PushPhone } from "./web-push";

const b = (s: string) => Buffer.from(s, "base64url");
const secret = "s".repeat(40);
function phone() {
  const keys = createECDH("prime256v1"); keys.generateKeys(); const auth = randomBytes(16);
  const details: PushPhone = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh: keys.getPublicKey().toString("base64url"), auth: auth.toString("base64url") };
  // What the phone does on receiving it.
  const open = (sent: Uint8Array) => {
    const m = Buffer.from(sent), salt = m.subarray(0, 16), from = m.subarray(21, 86), h = (s: Buffer, k: Buffer, i: Buffer | string, n: number) => Buffer.from(hkdfSync("sha256", k, s, i, n));
    const key = h(auth, keys.computeSecret(from), Buffer.concat([Buffer.from("WebPush: info\0"), keys.getPublicKey(), from]), 32);
    const d = createDecipheriv("aes-128-gcm", h(salt, key, "Content-Encoding: aes128gcm\0", 16), h(salt, key, "Content-Encoding: nonce\0", 12));
    d.setAuthTag(m.subarray(-16)); const text = Buffer.concat([d.update(m.subarray(86, -16)), d.final()]);
    assert.equal(text.at(-1), 2); return text.subarray(0, -1).toString();
  };
  return { details, open };
}

test("encryption matches the published RFC 8291 example", () => {
  const sender = createECDH("prime256v1"); sender.setPrivateKey(b("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
  assert.equal(sender.getPublicKey().toString("base64url"), "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
  const sent = encryptPush("When I grow up, I want to be a watermelon", { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" }, b("DGv6ra1nlYgDCS1FRnbzlw"), sender);
  assert.equal(sent.toString("base64url"), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});
test("an advisor's alerts say what happened without naming the customer or the car", () => {
  assert.deepEqual(decisionMessage({ state: "returned", kind: "credit", bill_id: "b" }, "s"), { title: "Credit request returned", body: "Open it to see why and send it again.", tag: "s", bill: "b" });
  assert.equal(decisionMessage({ state: "approved", kind: "insurance", bill_id: "b" }, "s").title, "Insurance request approved");
  assert.deepEqual(paidMessage({ bills: 1, reference: "INV-1", amount_paise: 100000, bill_id: "b" }), { title: "Bill paid", body: "INV-1, ₹1,000.00", tag: "paid-b", bill: "b" });
  assert.equal(paidMessage({ bills: 2, reference: "INV-1", amount_paise: 100000, bill_id: "b" }).body, "2 bills, ₹1,000.00"); assert.equal(leftMessage({ bills: 1, reference: null, bill_id: "b" }).body, "Your bill went out through the gate.");
  assert.deepEqual(reminderMessage({ by: "Asha" }, "g"), { title: "Your bill is needed", body: "Asha is waiting for your department's bill. Open BillDesk to see which car.", tag: "remind-g" });
});
test("the signature is BillDesk's, for that phone service only, and the key never changes", () => {
  const pair = pushKey(secret), now = Date.UTC(2026, 11, 29);
  assert.deepEqual(pushKey(secret).getPublicKey(), pair.getPublicKey()); assert.notDeepEqual(pushKey("t".repeat(40)).getPublicKey(), pair.getPublicKey());
  assert.throws(() => pushKey("short"), /not configured/); assert.throws(() => pushKey(undefined), /not configured/);
  const [, jwt, k] = /^vapid t=(\S+), k=(\S+)$/.exec(pushSignature("https://web.push.apple.com/x/y", "https://billdesk.test", pair, now))!, [head, claims, signature] = jwt.split(".");
  assert.deepEqual(JSON.parse(b(claims).toString()), { aud: "https://web.push.apple.com", exp: now / 1000 + 43200, sub: "https://billdesk.test" });
  const pub = b(k); assert.deepEqual(pub, pair.getPublicKey());
  const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") } });
  assert.ok(verify("sha256", Buffer.from(head + "." + claims), { key, dsaEncoding: "ieee-p1363" }, b(signature)));
});
test("a phone can read what is sent, and a removed phone is reported as gone", async () => {
  const p = phone(), pair = pushKey(secret), message = requestMessage({ kind: "credit", amount_paise: 3226000, by: "Akhil", bill_id: "b1" }, "0f0e0d0c-0b0a-4908-8706-050403020100");
  let calls: RequestInit[] = [];
  const answer = (...codes: number[]) => { calls = []; return (async (_: unknown, init: RequestInit) => { calls.push(init); const code = codes[Math.min(calls.length, codes.length) - 1]; if (!code) throw new TypeError("offline"); return new Response(null, { status: code }); }) as unknown as typeof fetch; };
  assert.equal(await sendPush(p.details, message, pair, "https://x.test", answer(201)), "sent");
  assert.deepEqual(JSON.parse(p.open(calls[0].body as Uint8Array)), { title: "Credit approval needed", body: "₹32,260.00, from Akhil", tag: message.tag, bill: "b1" });
  assert.equal((calls[0].headers as Record<string, string>).Topic, "0f0e0d0c0b0a49088706050403020100");
  const quiet = console.error; console.error = () => {};
  try {
    for (const code of [404, 410]) assert.equal(await sendPush(p.details, message, pair, "https://x.test", answer(code)), "gone");
    assert.equal(await sendPush(p.details, message, pair, "https://x.test", answer(403)), "failed"); assert.equal(calls.length, 1);
    assert.equal(await sendPush(p.details, message, pair, "https://x.test", answer(503, 201)), "sent"); assert.equal(calls.length, 2);
    assert.equal(await sendPush(p.details, message, pair, "https://x.test", answer(0)), "failed"); assert.equal(calls.length, 2);
  } finally { console.error = quiet; }
});
test("only real phone services and complete details are accepted", () => {
  const p = phone().details, give = (endpoint: string, keys: object = { p256dh: p.p256dh, auth: p.auth }) => normalizePhone({ endpoint, keys });
  for (const host of ["fcm.googleapis.com", "web.push.apple.com", "updates.push.services.mozilla.com", "sg2p.notify.windows.com"]) assert.equal(give(`https://${host}/a`).p256dh, p.p256dh);
  for (const bad of ["http://fcm.googleapis.com/a", "https://evil.test/a", "https://evilgoogleapis.com/a", "https://fcm.googleapis.com.evil.test/a", "https://127.0.0.1/a", "https://fcm.googleapis.com:8443/a", "https://fcm.googleapis.com@evil.test/", "nonsense"]) assert.throws(() => give(bad), Error, bad);
  for (const keys of [{}, { p256dh: p.p256dh, auth: "AA" }, { p256dh: "AA", auth: p.auth }]) assert.throws(() => give("https://fcm.googleapis.com/a", keys), /Invalid/);
  assert.throws(() => normalizePhone(null), /Invalid/);
});
test("the wording names the kind, amount and advisor", () => {
  assert.deepEqual(requestMessage({ kind: "insurance", amount_paise: null, by: "A", bill_id: "b" }, "t"), { title: "Insurance approval needed", body: "From A", tag: "t", bill: "b" });
  assert.deepEqual(cancellationMessage({ reference: "TX-1", by: "A", bill_id: "b" }), { title: "Cancellation requested", body: "TX-1, from A", tag: "b", bill: "b" });
});
