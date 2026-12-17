import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import QRCode from "qrcode";
import { gateCodeFromLink, gateMessage, gateCodePattern } from "./gate-pass";
import { newGatePass, codeForGatePass } from "./gate-pass-server";
test("unguessable reproducible pass codes store only a hash and reject altered links", async () => {
 process.env.GATE_PASS_SIGNING_SECRET = "test-only-secret-".repeat(3);
 const pass = newGatePass();
 assert.match(pass.code, gateCodePattern);
 assert.equal(codeForGatePass(pass.id), pass.code);
 assert.notEqual(newGatePass().code, pass.code);
 assert.equal(pass.hash, createHash("sha256").update(pass.code).digest("hex"));
 const origin = "https://billdesk.example", link = `${origin}/g/${pass.code}`;
 assert.equal(gateCodeFromLink(link, origin), pass.code);
 for (const value of [pass.code, link + "/", link + "?foo=1", link + "#x", link.replace("https:", "http:"), link.replace("billdesk.example", "evil.example"), link.replace("/g/", "/b/"), link.replace("https://", "https://staff:pass@")]) assert.equal(gateCodeFromLink(value, origin), null);
 const image = await QRCode.toDataURL(link, { width: 360, margin: 4 });
 assert.ok(image.startsWith("data:image/png;base64,"));
 const message = gateMessage({ status: "Valid", customerName: "Customer", vehicle: "KL01AB1234" });
 assert.ok(!message.includes(link)); assert.ok(!message.includes("http")); assert.ok(message.includes("one exit")); assert.ok(message.includes("valid until used")); assert.ok(message.includes("KL01AB1234")); assert.ok(message.includes("Nippon Bill"));
 const multiJobMessage = gateMessage({ status: "Valid", customerName: "Customer", vehicle: "KL01AB1234", vin: "MBJAABAA701400984", customerReference: "I23287965", documents: [
  { billId: "a", invoiceNumber: "INV-1", invoiceDate: "2026-11-14", jobNumber: "RO-1", jobDate: "2026-11-14", amount: 2186800 },
  { billId: "b", invoiceNumber: "INV-2", invoiceDate: "2026-11-15", jobNumber: null, jobDate: null, amount: null },
 ] });
 assert.ok(multiJobMessage.includes("R.O./W.O. No.: RO-1")); assert.ok(multiJobMessage.includes("R.O./W.O. No.: Not provided"));
 assert.equal(multiJobMessage.match(/R\.O\.\/W\.O\. No\./g)?.length, 2);
 assert.ok(multiJobMessage.includes("VIN: MBJAABAA701400984 · Customer ID: I23287965"));
 assert.ok(multiJobMessage.includes("Amount: ₹21,868.00"));
 assert.ok(multiJobMessage.includes("Amount: Not provided"));
 assert.ok(!message.includes("VIN:") && !message.includes("Customer ID:"), "Missing identifiers leave no stray blank line");
 process.env.GATE_PASS_SIGNING_SECRET = "short";
 assert.throws(() => newGatePass(), /not configured/);
});

test("counter-sale gate pass without a vehicle registration reads naturally", () => {
 const message = gateMessage({ status: "Valid", customerName: "Car Care Autos", vehicle: "" });
 assert.ok(!message.includes("for vehicle"));
 assert.ok(message.includes("your Nippon Bill gate pass is ready"));
 assert.ok(message.includes("Security will confirm your exit"));
 assert.ok(!message.includes("verify your vehicle"));
});

test("compact gate pass keeps linked documents, escapes customer text and places QR first", async () => {
 const { gatePassDocument } = await import('./gate-pass-document');
 const html = gatePassDocument({status:'Valid',id:'test-pass',number:7,vehicle:'KL01AB1234',customerName:'<script>bad</script>',issuedBy:'Test Cashier',documents:Array.from({length:4},(_,i)=>({billId:String(i),invoiceNumber:`INV-${i}`,invoiceDate:'2026-11-28',jobNumber:`RO-${i}`,jobDate:'2026-11-28',amount:null}))},'data:image/png;base64,test','test-nonce');
 assert.ok(html.indexOf('<div class="qr">') < html.indexOf('<div class="customer">'));
 assert.ok(html.includes('&lt;script&gt;bad&lt;/script&gt;'));
 assert.ok(html.includes('INV-3') && html.includes('2 more linked invoices'));
 assert.ok(html.includes('Security must verify online'));
 const failed = gatePassDocument({status:'Invalid'},'', 'test-nonce', 'Verification unavailable');
 assert.ok(!failed.includes('<img') && failed.includes('Verification unavailable'));
});

test("counter-sale gate pass document falls back to the customer name with no vehicle heading", async () => {
 const { gatePassDocument } = await import('./gate-pass-document');
 const html = gatePassDocument({status:'Valid',id:'test-pass',number:8,vehicle:'',customerName:'Car Care Autos',issuedBy:'Test Cashier'},'data:image/png;base64,test','test-nonce');
 assert.ok(html.includes('<h3>Car Care Autos</h3>'));
 assert.ok(html.includes('Counter sale -- no vehicle recorded'));
 assert.ok(html.includes('Security must confirm exit online.'));
});
