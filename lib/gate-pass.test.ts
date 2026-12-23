import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import QRCode from "qrcode";
import type { Payment } from "./desk";
import { gateCodeFromLink, gateMessage, gateCodePattern, type GateBill, type GatePass } from "./gate-pass";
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

test("a car with no plate is shown by its chassis number", async () => {
 const pass: GatePass = { status: "Valid", id: "p", number: 9, customerName: "Asha", vehicle: "MBJUYML1STJ239079", vin: "MBJUYML1STJ239079" };
 const message = gateMessage(pass);
 assert.ok(message.includes("gate pass for chassis no. MBJUYML1STJ239079 is ready")); assert.ok(!message.includes("VIN:"), "not repeated");
 const { gatePassDocument } = await import('./gate-pass-document');
 assert.ok(gatePassDocument(pass, "data:image/png;base64,test", "n").includes("<h3>Chassis no. MBJUYML1STJ239079</h3>"));
 assert.ok(gateMessage({ ...pass, vehicle: "KL01AB1234" }).includes("for vehicle KL01AB1234 is ready"));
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

test("the message states how each bill was paid", () => {
 const doc = (billId: string, amount: number | null) => ({ billId, invoiceNumber: "INV-" + billId, invoiceDate: "2026-12-22", jobNumber: "RO-" + billId, jobDate: "2026-12-22", amount });
 const paid = (bill_id: string, amount_paise: number, payer: "customer" | "insurer" = "customer", extra = {}) => ({ id: bill_id + payer + amount_paise, bill_id, amount_paise, payer, method: "Cash", occurred_at: "", recorded_at: "", recorded_by: "c", source: "cashier", reversal_of: null, reason: null, ...extra }) as Payment;
 const arrangement = (kind: "credit" | "insurance", details = {}) => ({ id: "s", number: 1, kind, state: "approved", details, revoked: false, created_at: "", recorded_by: "a" }) as GateBill["settlement"];
 const say = (bills: GateBill[], payments: Payment[] = []) => gateMessage({ status: "Valid", customerName: "Asha", vehicle: "KL1", documents: bills.map(b => doc(b.id, b.amount_paise)) }, bills, payments);
 const cash: GateBill = { id: "1", amount_paise: 2186800 }, credit: GateBill = { id: "2", amount_paise: 2186800, settlement: arrangement("credit", { dueDate: "2027-01-10" }) };

 const full = say([cash], [paid("1", 2186800)]);
 assert.ok(full.includes("R.O./W.O. No.: RO-1 · Date: 22 Dec 2026 · Amount: ₹21,868.00\nPayment: Paid in full")); assert.ok(!full.includes("due"));
 assert.ok(say([credit]).includes("Payment: On credit · Balance due: ₹21,868.00 by 10 Jan 2027")); assert.ok(!say([credit]).includes("Total balance"));
 assert.ok(say([credit], [paid("2", 186800)]).includes("Payment: On credit · Paid: ₹1,868.00 · Balance due: ₹20,000.00 by 10 Jan 2027"));
 assert.ok(say([credit], [paid("2", 2186800)]).includes("Payment: Paid in full"), "a credit bill paid off since is simply paid");
 assert.ok(say([credit], [paid("2", 2186800), paid("2", -2186800)]).includes("Balance due: ₹21,868.00"), "a reversed payment is owed again");
 assert.ok(say([credit], [paid("2", 2186800, "customer", { is_archived: true })]).includes("Balance due: ₹21,868.00"), "archived history does not count");
 assert.ok(say([credit, { ...credit, id: "3", amount_paise: 100000 }]).includes("Total balance due: ₹22,868.00"));

 const claim: GateBill = { id: "4", amount_paise: 5000000, customer_share_paise: 200000, settlement: arrangement("insurance", { insurer: "Acme General" }) };
 assert.ok(say([claim], [paid("4", 200000)]).includes("Payment: Insurance claim (Acme General) · Your share paid: ₹2,000.00 · Insurer to pay: ₹48,000.00"));
 assert.ok(!say([claim], [paid("4", 200000)]).includes("balance due"), "the insurer's part is not the customer's debt");
 assert.ok(say([{ ...claim, customer_share_paise: 0 }]).includes("Payment: Insurance claim (Acme General) · Insurer to pay: ₹50,000.00"));
 assert.ok(say([claim], [paid("4", 200000), paid("4", 4800000, "insurer")]).includes("Payment: Paid in full"));
 assert.ok(say([{ id: "6", amount_paise: 0 }]).includes("Amount: ₹0.00\nNo payment needed"));
 const note = say([{ id: "5", amount_paise: null }]); assert.ok(note.includes("No payment needed")); assert.ok(!note.includes("Not provided"));
});
