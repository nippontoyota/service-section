import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { paise, financialFields } from "./pdf/financial";
import { extractBills, extractCustomerReference } from "./pdf/extract";
import { balance, cashierDailyReport, customerKey, groupCustomers, indiaDate, report, paymentMethod, paymentMethods, tokenNumber, transactionId, paymentReferenceLabel, insurerPaymentMethods, compareCashierTokens } from "./desk";
import { freshDemo, demoAction, demoDeleteStaff, upgradeDemo } from "./desk-demo";
import { fixtureSnapshot } from "./test-fixtures";
import { importReferenceBills } from "./import-reference-bills";
import { parseReferenceBills } from "./reference-bills";

test("money uses exact paise and rejects malformed values", () => {
  assert.equal(paise("1,25,075.09"), 12507509);
  assert.equal(paise("41305.0"), 4130500);
  for (const invalid of ["-1", "1.999", "NaN", "", "999999999999999"]) assert.equal(paise(invalid), null);
});
test("conflicting totals and dates are not guessed", () => {
  const result = financialFields("Grand Total: 100\nG.Total 200\nInvoice Date 31/02/2026");
  assert.equal(result.amountPaise, null); assert.equal(result.invoiceDate, null);
});
test("cash heading and standard terms do not imply a collection", () => {
  const result = financialFields("Tax Invoice(Cash)\nGrand Total 100.00\nInvoice Date 04/11/2026\nCustomer has made the payment thereafter.");
  assert.equal(result.amountPaise, 10000); assert.deepEqual(result.paymentEvidence, []);
});
test("payment fragments never override the service invoice total or create partial collections", () => {
  const result = financialFields("Grand Total: 20,000\nInvoice Date 04/11/2026\nPayment Date: 04/11/2026\nCash paid: 5,000\nUPI paid: 15,000\nAmount paid: 20,000");
  assert.equal(result.amountPaise,2000000);
  assert.deepEqual(result.paymentEvidence,[]);
  assert.deepEqual(financialFields("Grand Total 100\nAmount Paid 50").paymentEvidence,[]);
});
test("full bill settlement, retries, reversal and drill-down reconcile", () => {
  let data = fixtureSnapshot();
  const cashier = data.staff.find(p => p.role === "cashier")!;
  const admin = data.staff.find(p => p.role === "super_admin")!;
  const advisor = data.staff.find(p => p.role === "service_advisor")!;
  assert.throws(() => demoAction(data,advisor,"approve","sample-4"));
  assert.throws(() => demoAction(data,advisor, "collect", "sample-4", "", "Cash"));
  data.payments = data.payments.filter(p => p.bill_id !== "sample-0");
  assert.equal(balance(data.bills[0], data.payments),2000000);
  data = demoAction(data,cashier, "collect", "sample-0", "", "Cash");
  const count = data.payments.length;
  data = demoAction(data,cashier, "collect", "sample-0", "", "Cash");
  assert.equal(data.payments.length,count);
  assert.equal(balance(data.bills[0],data.payments),0);
  const payment = data.payments.at(-1)!;
  data = demoAction(data,admin,"reverse",payment.id,"Wrong bill selected");
  data = demoAction(data,admin,"reverse",payment.id,"Repeated request");
  assert.equal(data.payments.length,count+1);
  assert.equal(balance(data.bills[0],data.payments),2000000);
  const summary = report(data);
  assert.deepEqual(summary.paid.map(b => b.id), ["sample-1"]);
  assert.deepEqual(summary.unpaid.map(b => b.id), ["sample-0", "sample-2", "sample-3", "sample-4", "sample-5"]);
  assert.equal(summary.paidAmount, 4130500);
  assert.equal(summary.unpaidAmount, 9789200);
  assert.equal(summary.pending.length,2);
  data = demoAction(data,cashier, "collect", "sample-0", "", "Cash");
  assert.equal(report(data).paid.length, 2, "Repaid bills count once despite multiple payment entries");
  assert.equal(report(data).unpaid.length, 4);
});
test("admin bill totals cover all dates, exclude drafts and notes, and respect advisor and payment status", () => {
  const data = fixtureSnapshot();
  data.bills[0].invoice_date = "2000-01-01";
  data.bills[5].amount_paise = null;
  const bill = data.bills[4];
  data.bills.push(
    { ...bill, id: "missing-date", invoice_date: null, uploaded_by: "other-advisor" },
    { ...bill, id: "draft", uploads: { original_filename: "draft.pdf", confirmed_at: null } },
    { ...bill, id: "note", amount_paise: null, amount_evidence: "No monetary total stated; supporting note", field_confidence: { document: { kind: "warranty_note", billType: "Warranty", billedTo: "", typeEvidence: "" } } },
  );
  data.payments.push({ ...data.payments[0], id: "archived", bill_id: data.bills[2].id, amount_paise: data.bills[2].amount_paise!, is_archived: true });
  const summary = report(data);
  assert.equal(summary.paid.length, 2);
  assert.equal(summary.unpaid.length, 5);
  assert.equal(summary.pending.length, 3);
  assert.equal(summary.paidAmount, 6130500);
  assert.equal(summary.unpaidAmount, 10914400);
  assert.equal(summary.unreadAmounts, 1);
  assert.ok(summary.pending.every(b => summary.unpaid.includes(b)));
  const filtered = report(data, "other-advisor");
  assert.deepEqual(filtered.paid, []);
  assert.deepEqual(filtered.unpaid.map(b => b.id), ["missing-date"]);
  assert.equal(filtered.pending.length, 1);
  assert.equal(filtered.unpaidAmount, bill.amount_paise);
  assert.equal(report(data, "no-advisor").unpaid.length, 0);
});
test("India midnight is reported on the correct day", () => {
  assert.equal(indiaDate("2026-11-03T18:29:59Z"), "2026-11-03");
  assert.equal(indiaDate("2026-11-03T18:30:00Z"), "2026-11-04");
});
test("cashier daily analytics uses submission day and tracks current collections", () => {
  let data = fixtureSnapshot();
  const day = "2026-11-05";
  data.bills.forEach(b => { b.invoice_date = "2026-10-01"; b.uploads!.confirmed_at = day + "T09:00:00Z"; });
  data.bills[5].amount_paise = null;
  const bill = data.bills[4];
  data.bills.push(
    { ...bill, id: "other-day", uploads: { ...bill.uploads!, confirmed_at: "2026-11-04T09:00:00Z" } },
    { ...bill, id: "missing-date", invoice_date: null, uploads: { ...bill.uploads!, confirmed_at: "2026-11-04T09:00:00Z" } },
    { ...bill, id: "draft", uploads: { original_filename: "draft.pdf", confirmed_at: null } },
    { ...bill, id: "note", amount_paise: null, amount_evidence: "No monetary total stated; supporting note", field_confidence: { document: { kind: "warranty_note", billType: "Warranty", billedTo: "", typeEvidence: "" } } },
  );
  data.payments.push({ ...data.payments[0], id: "archived", bill_id: data.bills[2].id, amount_paise: data.bills[2].amount_paise!, is_archived: true });
  assert.deepEqual(cashierDailyReport(data, day), { bills: 6, paid: 2, unpaid: 4, billedAmount: 12969700, paidAmount: 6130500, collectedAmount: 6130500, unpaidAmount: 6839200, unreadAmounts: 1 });
  const cashier = data.staff.find(p => p.role === "cashier")!;
  data = demoAction(data, cashier, "collect", bill.id, "", "Cash");
  // Payment on a later day still settles the invoice in its original day's summary.
  data.payments.at(-1)!.occurred_at = "2026-11-06T18:30:00Z";
  const paid = cashierDailyReport(data, day);
  assert.equal(paid.paid, 3); assert.equal(paid.unpaid, 3);
  assert.equal(paid.billedAmount, paid.paidAmount + paid.unpaidAmount);
  data = demoAction(data, data.staff.find(p => p.role === "super_admin")!, "reverse", data.payments.at(-1)!.id, "Correction");
  assert.equal(cashierDailyReport(data, day).unpaid, 4);
  assert.deepEqual(cashierDailyReport(data, "2026-11-07"), { bills: 0, paid: 0, unpaid: 0, billedAmount: 0, paidAmount: 0, collectedAmount: 0, unpaidAmount: 0, unreadAmounts: 0 });
});
test("customer groups span bills and vehicles without merging names alone", () => {
  const data = fixtureSnapshot();
  const groups = groupCustomers(data.bills);
  const asha = groups.find(g=>g.name==="Asha Nair")!;
  assert.equal(asha.bills.length,2);
  assert.equal(asha.total,3488100);
  const bill = data.bills[0];
  assert.equal(customerKey(bill),customerKey({...bill,vin:"DIFFERENT",vehicle_no_display:"OTHER"}));
  assert.notEqual(customerKey(bill),customerKey({...bill,customer_reference:"OTHER"}));
  const unknown={...bill,customer_reference:null,vin:"",vehicle_no_display:""};
  assert.notEqual(customerKey(unknown),customerKey({...unknown,id:"another"}));
  const fallback={...bill,customer_reference:null};
  assert.equal(customerKey(fallback),customerKey({...fallback,customer_name:" asha  NAIR "}));
  assert.notEqual(customerKey(fallback),customerKey({...fallback,vin:"MA3FJEB1S00A99999"}));
});
test("customer IDs preserve leading zeros and ambiguous IDs are not guessed", () => {
  assert.equal(extractCustomerReference("Customer ID: 00013680"),"00013680");
  assert.equal(extractCustomerReference("Customer ID C16008923"),"C16008923");
  assert.equal(extractCustomerReference("Customer ID C16008923\nCustomer ID C16008924"),"");
});
test("old demo partials remain archived without inventing a full collection", () => {
  const data=fixtureSnapshot(); delete data.schema_version;
  data.payments[0].amount_paise=500000;
  const migrated=upgradeDemo(data);
  assert.equal(migrated.payments[0].amount_paise,500000);
  assert.equal(migrated.payments[0].is_archived,true);
  assert.equal(balance(migrated.bills[0],migrated.payments),2000000);
  const full=structuredClone(data);
  full.payments.push({...full.payments[0],id:"old-second",amount_paise:1500000});
  const reconciled=upgradeDemo(full);
  assert.equal(balance(reconciled.bills[0],reconciled.payments),0);
  assert.equal(reconciled.payments.filter(p=>p.bill_id==="sample-0"&&!p.is_archived).length,1);
});
const samples: [string, number, string, string][] = [
  ["ACA1145.pdf",4075200,"2026-09-23","ACA/26-27/1145"], ["ATA545.pdf",1488100,"2026-08-31","AA26-01545"],
  ["INA2600101.pdf",4130500,"2026-04-22","INA26-00101"], ["TXA24-23030.pdf",1275900,"2025-01-22","TXA24-23030"],
];
for (const [file, amount, date, reference] of samples) test("PDF extraction: " + file, { skip: !existsSync(file) }, async () => {
  const result = await extractBills(new Uint8Array(readFileSync(file)));
  assert.equal(result.bills.length,1,"Continuation pages must remain one invoice");
  assert.equal(result.bills[0].amountPaise,amount);
  assert.equal(result.bills[0].invoiceDate,date);
  assert.equal(result.bills[0].invoiceReference,reference);
  assert.ok(result.bills[0].customerName);
  assert.ok(!/^(ID|Invoice No|Customer Add)/.test(result.bills[0].customerName));
  assert.deepEqual(result.bills[0].paymentEvidence,[]);
  const expected: Record<string,string>={"ACA1145.pdf":"","ATA545.pdf":"00013680","INA2600101.pdf":"I22307224","TXA24-23030.pdf":"C16008923"};
  assert.equal(result.bills[0].customerReference,expected[file]);
});

test("local workspace starts empty, with no fabricated bills or payments", () => {
  assert.equal(freshDemo().bills.length,0);
  assert.equal(freshDemo().payments.length,0);
});
test("reference import removes only built-in samples and preserves decisions on repeats", () => {
  const existing=fixtureSnapshot();
  const real={...existing.bills[0],id:"user-upload",upload_id:"user-upload",uploads:{original_filename:"user.pdf",confirmed_at:new Date().toISOString(),file_hash:"user-hash"}};
  existing.bills.push(real);
  const imported={...real,id:"reference",upload_id:"reference",reference_file:"ATA545.pdf",bill_type:"Counter sales",approval_status:"pending" as const,approved_at:null,approved_by:null,uploads:{original_filename:"ATA545.pdf",confirmed_at:new Date().toISOString(),file_hash:"reference-hash"}};
  const first=importReferenceBills(existing,[imported]);
  assert.deepEqual(first.bills.map(b=>b.id),["user-upload","reference"]);
  assert.equal(first.payments.length,0);
  assert.equal(existing.bills.length,7,"Original snapshot remains available for backup");
  first.bills[1].approval_status="approved";
  first.bills[1].approved_by="demo-cashier";
  const again=importReferenceBills(first,[imported]);
  assert.equal(again.bills.length,2);
  assert.equal(again.bills[1].approval_status,"approved");
  assert.equal(again.audit.length,1);
});
test("three reference files use the real parser with supplied types and no invented payment state",
  {skip:!["ATA545.pdf","ACA1145.pdf","INA2600101.pdf"].every(f=>existsSync(f))},async()=>{
  const bills=await parseReferenceBills();
  assert.equal(bills.length,3);
  assert.equal(bills.reduce((s,b)=>s+b.amount_paise!,0),9693800);
  assert.deepEqual(bills.map(b=>b.bill_type),["Counter sales","Accessories · non-TGA","Insurance claim"]);
  assert.ok(bills.every(b=>b.approval_status==="pending"&&b.approved_by===null&&b.reference_file&&b.uploads?.file_hash));
  assert.equal(importReferenceBills(importReferenceBills(freshDemo(),bills),await parseReferenceBills()).bills.length,3);
});

test("single-step payment rejects incomplete, duplicate and draft bills without recording a collection", () => {
  const data = fixtureSnapshot();
  const cashier = data.staff.find(p => p.role === "cashier")!;
  const bill = data.bills.find(b => b.id === "sample-4")!;
  for (const change of [{ amount_paise: null }, { invoice_date: null }, { invoice_reference: " " }, { invoice_reference: data.bills[0].invoice_reference }, { uploads: { original_filename: "draft.pdf", confirmed_at: null } }]) {
    const invalid = structuredClone(data);
    Object.assign(invalid.bills.find(b => b.id === bill.id)!, change);
    assert.throws(() => demoAction(invalid, cashier, "collect", bill.id, "", "Cash"));
    assert.equal(invalid.payments.length, data.payments.length);
    assert.equal(invalid.bills.find(b => b.id === bill.id)!.approval_status, "pending");
  }
  bill.amount_paise = 0;
  const paid = demoAction(data, cashier, "collect", bill.id, "", "Cash");
  assert.equal(paid.bills.find(b => b.id === bill.id)!.approval_status, "approved");
  assert.equal(paid.payments.length, data.payments.length);
  assert.equal(paid.audit[0].action, "collect");
});

test("payment methods require a choice and Other requires a description", () => {
  for (const method of paymentMethods.filter(value => value !== "Other")) {
    assert.equal(paymentMethod(method, "stale custom value"), method);
    const data = fixtureSnapshot();
    const paid = demoAction(data, data.staff.find(p => p.role === "cashier")!, "collect", "sample-4", "", method, "", "00123");
    assert.equal(paid.payments.at(-1)!.method, method);
  }
  for (const method of [undefined, null, "", "Invalid", 123]) assert.throws(() => paymentMethod(method));
  for (const other of [undefined, null, "", "   ", "x".repeat(101), 123]) assert.throws(() => paymentMethod("Other", other));
  assert.equal(paymentMethod("Other", "  Bank transfer  "), "Other: Bank transfer");
  const data = fixtureSnapshot();
  const cashier = data.staff.find(p => p.role === "cashier")!;
  assert.throws(() => demoAction(data, cashier, "collect", "sample-4"), /Choose a payment method/);
  assert.throws(() => demoAction(data, cashier, "collect", "sample-4", "", "Other", "  "), /Specify/);
  const paid = demoAction(data, cashier, "collect", "sample-4", "", "Other", "Bank transfer");
  assert.equal(paid.payments.at(-1)!.method, "Other: Bank transfer");
  assert.equal(paid.audit[0].detail.payment_method, "Other: Bank transfer");
  const retry = demoAction(paid, cashier, "collect", "sample-4", "", "Cash");
  assert.deepEqual(retry.payments, paid.payments);
  const reversed = demoAction(paid, data.staff.find(p => p.role === "super_admin")!, "reverse", paid.payments.at(-1)!.id, "Correction");
  assert.equal(reversed.payments.at(-1)!.method, "Other: Bank transfer");
});
test("manual tokens preserve leading zeros and prefixes and allow unassigned bills", () => {
  assert.equal(tokenNumber("  0012  "), "0012");
  assert.equal(tokenNumber("A-012"), "A-012");
  for (const value of [null, undefined, "", "  "]) assert.equal(tokenNumber(value), null);
  for (const value of [123, {}, "1".repeat(31)]) assert.throws(() => tokenNumber(value));
});

test("transaction IDs preserve leading zeros through retries and reversals", () => {
  assert.equal(transactionId(" 0012-ABC ", "GPay"), "0012-ABC");
  for (const value of [undefined, null, "", "   "]) assert.throws(() => transactionId(value, "GPay"), /required/);
  for (const value of [123, {}, "x".repeat(101)]) assert.throws(() => transactionId(value, "GPay"), /Transaction ID/);
  let data = fixtureSnapshot();
  const cashier = data.staff.find(p => p.role === "cashier")!;
  const admin = data.staff.find(p => p.role === "super_admin")!;
  data.payments = data.payments.filter(p => p.bill_id !== "sample-0");
  data = demoAction(data, cashier, "collect", "sample-0", "", "GPay", "", " 0012-ABC ");
  const payment = data.payments.at(-1)!;
  assert.equal(payment.transaction_id, "0012-ABC");
  assert.equal(data.audit[0].detail.transaction_id, "0012-ABC");
  data = demoAction(data, cashier, "collect", "sample-0", "", "Cash", "", "replacement");
  assert.equal(data.payments.at(-1)!.transaction_id, "0012-ABC");
  data = demoAction(data, admin, "reverse", payment.id, "Wrong invoice");
  assert.equal(data.payments.at(-1)!.transaction_id, "0012-ABC");
});
test("permanent staff deletion protects admins and retains bill and payment history", () => {
  const data = fixtureSnapshot();
  const admin = data.staff.find(p => p.role === "super_admin")!;
  const cashier = data.staff.find(p => p.role === "cashier")!;
  assert.throws(() => demoDeleteStaff(data, cashier, admin.id), /Super admin/);
  assert.throws(() => demoDeleteStaff(data, admin, admin.id), /cannot be deleted/);
  const anotherAdmin = { ...admin, id: "another-admin", staff_id: "another_admin" };
  data.staff.push(anotherAdmin);
  assert.throws(() => demoDeleteStaff(data, anotherAdmin, admin.id), /cannot be deleted/);
  assert.throws(() => demoDeleteStaff(data, admin, "missing"), /not found/);
  const next = demoDeleteStaff(data, admin, cashier.id);
  assert.ok(!next.staff.some(p => p.id === cashier.id));
  assert.equal(next.bills.length, data.bills.length);
  assert.equal(next.payments.length, data.payments.length);
  assert.ok(next.payments.every(p => p.recorded_by !== cashier.id));
  assert.equal(next.audit[0].action, "delete_staff");
  for (const metric of ["paid", "unpaid", "pending"] as const) {
    assert.deepEqual(report(next)[metric].map(b => b.id), report(data)[metric].map(b => b.id));
  }
  assert.equal(report(next).paidAmount, report(data).paidAmount);
  assert.equal(report(next).unpaidAmount, report(data).unpaidAmount);
});

test("payment references only apply to GPay, cards, DD and cheques", () => {
  assert.equal(paymentReferenceLabel("GPay"), "Transaction ID");
  assert.equal(paymentReferenceLabel("Demand Draft"), "Transaction ID");
  assert.equal(paymentReferenceLabel("Cheque"), "Cheque number");
  assert.equal(paymentReferenceLabel("Card"), "Card slip number");
  for (const method of ["", "Cash", "Other", "Other: Bank transfer"]) assert.equal(paymentReferenceLabel(method), null);
  const data = fixtureSnapshot();
  data.payments = [];
  const cashier = data.staff.find(p => p.role === "cashier")!;
  for (const method of ["Cash", "GPay", "Card", "Cheque", "Demand Draft", "Other"]) {
    const result = demoAction(data, cashier, "collect", "sample-0", "", method, "Bank transfer", "00123");
    assert.equal(result.payments[0].transaction_id, ["Cash", "Other"].includes(method) ? null : "00123");
  }
});
test("cashier token order is numeric across customers, with missing tokens last and oldest submissions breaking ties", () => {
  const bill = fixtureSnapshot().bills[0];
  const rows = [
    { ...bill, id: "ten", token_number: "10" },
    { ...bill, id: "missing", token_number: null },
    { ...bill, id: "two-later", token_number: "002", uploads: { ...bill.uploads!, confirmed_at: "2026-11-10T10:00:00Z" } },
    { ...bill, id: "a-ten", token_number: "A10" },
    { ...bill, id: "two-first", customer_id: "another-customer", token_number: "2", uploads: { ...bill.uploads!, confirmed_at: "2026-11-10T09:00:00Z" } },
    { ...bill, id: "a-two", token_number: "A2" },
    { ...bill, id: "one", token_number: "1" },
  ];
  assert.deepEqual(rows.sort(compareCashierTokens).map(b => b.id), ["one", "two-first", "two-later", "ten", "a-two", "a-ten", "missing"]);
});

test("GPay, card, DD and cheque collections reject missing or whitespace references before changing a bill", () => {
  const data = fixtureSnapshot();
  const cashier = data.staff.find(p => p.role === "cashier")!;
  const before = structuredClone(data);
  for (const method of ["GPay", "Card", "Demand Draft", "Cheque"]) {
    for (const reference of [undefined, null, "", "   ", 123]) {
      assert.throws(() => demoAction(data, cashier, "collect", "sample-4", "", method, "", reference), new RegExp(paymentReferenceLabel(method) + " is required"));
    }
    assert.throws(() => transactionId("x".repeat(101), method), /up to 100 characters/);
    assert.equal(transactionId(" 00123 ", method), "00123");
  }
  assert.deepEqual(data, before);
  assert.equal(transactionId(undefined, "Cash"), null);
  assert.equal(transactionId(undefined, "Other: Bank transfer"), null);
});

test("a customer's card number is refused as a card slip number, and insurers never pay by cash or card", () => {
  // Published test card numbers, with and without spacing.
  for (const value of ["4111111111111111", "4111 1111 1111 1111", "5555-5555-5555-4444", "378282246310005"]) assert.throws(() => transactionId(value, "Card"), /card number, which must not be saved/);
  // Slip numbers: a 6-digit approval code, a 12-digit bank reference, and a long number that is not a card's.
  for (const value of ["004521", "636212345678", "4111111111111112", "TXN-4111111111111111"]) assert.equal(transactionId(value, "Card"), value);
  assert.equal(transactionId("4111111111111111", "GPay"), "4111111111111111");
  assert.deepEqual(insurerPaymentMethods, ["GPay", "Bank Transfer", "Cheque", "Demand Draft", "Other"]);
});
