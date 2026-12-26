import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { extractBills, extractedBillFields } from "./extract";
import { billType, customerKey, groupCustomers, isSupportingNote, report, submissionProblem, type DeskBill } from "../desk";
import { freshDemo } from "../desk-demo";

// Expected values verified against PDF contents, independent of their filenames.
type Sample = [file: string, invoice: string, pages: number, amount: number | null, date: string, customer: string, name: string, vehicle: string, job: string, type: string];
// Customer expectations stay local with the private source PDFs.
const expectationsPath = "samples/private/bill-expectations.json";
const samples: Sample[] = existsSync(expectationsPath)
  ? JSON.parse(readFileSync(expectationsPath, "utf8")) : [];
const cache = new Map<string, ReturnType<typeof extractBills>>();
test("PDF page limit is enforced using the document's actual page count", async () => {
  const pages = Array.from({ length: 101 }, (_, i) => `${i + 3} 0 R`).join(" ");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages}] /Count 101 >>`,
    ...Array.from({ length: 101 }, () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>")];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  await assert.rejects(extractBills(new Uint8Array(Buffer.from(pdf))), /100-page limit/);
});
function sample(file: string) {
  if (!cache.has(file)) cache.set(file, extractBills(new Uint8Array(readFileSync("bills/" + file))));
  return cache.get(file)!;
}
test("PDF parsing preserves input bytes and distinct upload hashes", { skip: !existsSync("bills/BP Insurance.pdf") }, async () => {
  const bytes = new Uint8Array(readFileSync("bills/BP Insurance.pdf"));
  const hash = () => createHash("sha256").update(bytes).digest("hex");
  const before = hash();
  const size = bytes.byteLength;
  await extractBills(bytes);
  assert.equal(bytes.byteLength, size);
  assert.equal(hash(), before);
  assert.notEqual(hash(), createHash("sha256").update("").digest("hex"));
});
for (const [file, invoice, pages, amount, date, customer, name, vehicle, job, type] of samples) {
  test("Content extraction: " + file, { skip: !existsSync("bills/" + file) }, async () => {
    const result = await sample(file);
    assert.equal(result.pageCount, pages);
    assert.equal(result.bills.length, 1, "Continuation pages stay with their invoice");
    const b = result.bills[0];
    assert.equal(b.invoiceReference, invoice, "A job card must never become the invoice number");
    assert.equal(b.amountPaise, amount);
    assert.equal(b.invoiceDate, date);
    assert.equal(b.customerReference, customer);
    assert.equal(b.customerName, name, "Group by vehicle owner, not third-party payer");
    assert.equal(b.vehicleNo, vehicle);
    assert.equal(b.jobCardReference, job);
    assert.equal(b.document.billType, type);
    assert.ok(b.document.billedTo);
    assert.ok(b.document.typeEvidence);
    assert.equal(b.vin.length, 17);
    assert.deepEqual(b.extractionIssues, []);
    assert.deepEqual(b.paymentEvidence, [], "Cash headings / filenames cannot record collections");
  });
}

test("A dealer-issued temporary registration is read as the vehicle number", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  page.drawText("Warranty Repair Note : BSK26-02634 Reg. No.T1126KL8166U", { font, size: 12, x: 20, y: 650 });
  const result = await extractBills(await doc.save());
  assert.equal(result.bills[0].vehicleNo, "T1126KL8166U");
  assert.equal(result.bills[0].confidence.vehicleNo, "high");
});

test("A Bharat Series plate (digits first) is read as the vehicle number instead of falling back to a stray match elsewhere", async () => {
 const doc = await PDFDocument.create();
 const font = await doc.embedFont(StandardFonts.Helvetica);
 const page = doc.addPage([500, 700]);
 page.drawText("Reg. No. 24BH4490N", { font, size: 12, x: 20, y: 650 });
 page.drawText("Delivery Date/Sale Reference: 30/11/2024/BL05", { font, size: 12, x: 20, y: 630 });
 page.drawText("GSJ26-15595", { font, size: 12, x: 20, y: 610 });
 const result = await extractBills(await doc.save());
 assert.equal(result.bills[0].vehicleNo, "24BH4490N");
 assert.equal(result.bills[0].confidence.vehicleNo, "high");
});

test("A legacy registration with no district-letter group (e.g. KL686006) is read from its own label, not stitched together from unrelated fields on the next lines", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  page.drawText("Tax Invoice No./Sales Invoice Reg. No. KL686006", { font, size: 12, x: 20, y: 650 });
  page.drawText("Delivery Date/Sale 29/09/2015/MV01", { font, size: 12, x: 20, y: 630 });
  page.drawText("GSJ26-15534", { font, size: 12, x: 20, y: 610 });
  const result = await extractBills(await doc.save());
  assert.equal(result.bills[0].vehicleNo, "KL686006");
  assert.equal(result.bills[0].confidence.vehicleNo, "high");
});

test("With no vehicle label at all, a blind scan never stitches a match across a line break", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  page.drawText("Delivery Date/Sale 29/09/2015/MV01", { font, size: 12, x: 20, y: 650 });
  page.drawText("GSJ26-15534", { font, size: 12, x: 20, y: 630 });
  const result = await extractBills(await doc.save());
  assert.equal(result.bills[0].vehicleNo, "");
  assert.equal(result.bills[0].confidence.vehicleNo, "missing");
});

test("An invoice number with no separating dash (e.g. TAMC26077304) is still read as a standalone reference line", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  page.drawText("Smiles Sales Invoice No. Reg. No. KL44H9676", { font, size: 12, x: 20, y: 650 });
  page.drawText("TAMC26077304", { font, size: 12, x: 20, y: 630 });
  const result = await extractBills(await doc.save());
  assert.equal(result.bills[0].invoiceReference, "TAMC26077304");
});

test("A grand total read with the value before the label (a reversed table-cell order) is still totalled", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  page.drawText("21,868.00   G.Total", { font, size: 12, x: 20, y: 650 });
  const result = await extractBills(await doc.save());
  assert.equal(result.bills[0].amountPaise, 2186800);
});

test("Accessories tax invoice template reads the detached customer name, repair order and Total Parts and Labour", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  const lines = [
    "TAX INVOICE",
    "Repair Order No. 731 Invoice No. ACC/26-27/725",
    "Invoice Date 08-12-2026",
    "Customer Name",
    "Customer Add.",
    // The Regn. No. value is run onto the customer-name line ahead of the name itself.
    "50492 SASI O T",
    "Parts Details",
    "Parts Total 27942.32",
    "Total Parts and Labour 27942",
  ];
  let y = 650;
  for (const line of lines) { page.drawText(line, { font, size: 12, x: 20, y }); y -= 20; }
  const result = await extractBills(await doc.save());
  const bill = result.bills[0];
  assert.equal(bill.customerName, "SASI O T");
  assert.equal(bill.document.billedTo, "SASI O T");
  assert.equal(bill.jobCardReference, "731");
  assert.equal(bill.amountPaise, 2794200);
  assert.deepEqual(bill.extractionIssues, []);
});

test("Shared owner IDs link service and coverage documents without grouping providers together", {
  // This test's assertions (group count, named warranty files, exact totals) are tied to one
  // specific 10-sample corpus -- a different or partial samples/private/bill-expectations.json
  // (e.g. a single newly reported sample) must still skip rather than run with wrong expectations.
  skip: samples.length !== 10 || !samples.every(([file]) => existsSync("bills/" + file)),
}, async () => {
  const bills: DeskBill[] = await Promise.all(samples.map(async ([file]) => {
    const b = (await sample(file)).bills[0];
    return {
      ...extractedBillFields(b), id: b.invoiceReference, upload_id: file, page_from: b.pageFrom, page_to: b.pageTo,
      uploaded_by: "demo-advisor", created_at: new Date().toISOString(), approved_at: null, approved_by: null,
      approval_status: "pending", status: "needs_review", uploads: { original_filename: file, confirmed_at: new Date().toISOString() },
    };
  }));
  const groups = groupCustomers(bills);
  assert.equal(groups.length, 10);
  const extendedWarranty = groups.find(g => g.reference === samples.find(([file]) => file === "Service & EW warranty.pdf")![5])!;
  const warranty = groups.find(g => g.reference === samples.find(([file]) => file === "Service & warranty.pdf")![5])!;
  assert.equal(extendedWarranty.bills.length, 2);
  assert.equal(extendedWarranty.total, 2951800);
  assert.equal(warranty.bills.length, 2);
  assert.equal(warranty.total, 2641800);
  assert.equal(warranty.missingAmounts, 0, "Covered notes are not failed monetary extractions");
  assert.equal(new Set(extendedWarranty.bills.map(b => b.vin)).size, 1);
  assert.equal(new Set(extendedWarranty.bills.map(b => b.job_card_reference)).size, 1);
  assert.equal(new Set(warranty.bills.map(b => b.job_card_reference)).size, 1);
  const assurant = bills.filter(b => billType(b) === "Extended warranty · Assurant");
  assert.equal(new Set(assurant.map(customerKey)).size, 2, "Same warranty company does not mean same customer");
  assert.equal(bills.filter(isSupportingNote).length, 4);
  const conflictingNote = { ...warranty.bills.find(isSupportingNote)!, amount_evidence: "Grand Total 100 · Grand Total 200", extraction_issues: ["Conflicting invoice totals. Upload a corrected PDF."] };
  assert.equal(isSupportingNote(conflictingNote), false, "Conflicting numeric totals still require review");
  const summary = report({ ...freshDemo(), bills });
  assert.equal(summary.pending.length, 8);
  assert.equal(summary.unpaid.length, 8, "Imported invoices await payment");
  assert.equal(summary.paidAmount, 0, "Import does not invent payments");
  assert.equal(bills.reduce((sum,b) => sum + (b.amount_paise ?? 0),0), 35912100);
});

test("only finished invoices and warranty or AMC notes can be submitted", async () => {
  const read = async (...lines: string[]) => {
    const doc = await PDFDocument.create(), page = doc.addPage(), font = await doc.embedFont(StandardFonts.Helvetica);
    lines.forEach((line, i) => page.drawText(line, { x: 40, y: 780 - i * 20, size: 11, font }));
    return extractedBillFields((await extractBills(await doc.save())).bills[0]) as unknown as DeskBill;
  };
  const invoice = await read("Tax Invoice", "TXD26-99999(Cash)", "Reg. No. KL01ZZ0001", "GSJ26-99999", "G.Total 1,180.00");
  assert.equal(submissionProblem(invoice), null);
  assert.equal(submissionProblem(await read("Warranty Repair Note : BSD26-99999", "Reg. No. KL01ZZ0001")), null);
  assert.equal(submissionProblem(await read("AMC Service Note : ASD26-99999", "Reg. No. KL01ZZ0001")), null);
  assert.match(submissionProblem(await read("Preview Invoice", "Reg. No. KL01ZZ0001", "GSJ26-99999", "G.Total 1,180.00"))!, /preview invoice/);
  assert.match(submissionProblem(await read("Job Order GSJ26-99999", "Reg. No: KL01ZZ0001"))!, /job card/);
  assert.match(submissionProblem(await read("Vehicle inspection report"))!, /not recognised/);
  assert.match(submissionProblem({ ...invoice, amount_paise: null })!, /total could not be read/);
  assert.match(submissionProblem({ ...invoice, invoice_reference: null })!, /No invoice number/);
  assert.equal(submissionProblem({ ...invoice, amount_paise: 0 }), null, "a zero-value invoice is still an invoice");
});
