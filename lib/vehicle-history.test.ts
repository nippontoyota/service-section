import assert from "node:assert/strict";
import test from "node:test";
import { creditOwed, fullPlate, historyState, type HistoryLine } from "./vehicle-history";

const line = (over: Partial<HistoryLine> = {}): HistoryLine => ({ id: "a", reference: "INV", vehicle: "KL07AB1234", name: "Test", at: "2026-12-30T05:00:00Z", role: "service_advisor", mine: false, amount_paise: 1000, left_paise: 1000, customer_left_paise: 1000, kind: null, approved: false, due_date: null, ...over });
test("a lookup needs the whole number plate", () => {
  assert.equal(fullPlate(" kl-07 ab 1234 "), "KL07AB1234"); for (const part of ["", "KL07", "12345", "MV01 GSJ26"]) assert.equal(fullPlate(part), "", part);
});
test("each past bill says how it stands", () => {
  assert.equal(historyState(line()), "Not paid"); assert.equal(historyState(line({ left_paise: 0 })), "Paid in full"); assert.equal(historyState(line({ amount_paise: null, left_paise: null })), "No amount stated");
  assert.equal(historyState(line({ kind: "credit" })), "Not approved yet"); assert.equal(historyState(line({ kind: "credit", approved: true })), "On credit"); assert.equal(historyState(line({ kind: "credit", approved: true, left_paise: 0 })), "Paid in full");
  assert.equal(historyState(line({ kind: "insurance", approved: true })), "Customer share due"); assert.equal(historyState(line({ kind: "insurance", approved: true, customer_left_paise: 0 })), "Insurer to pay");
  assert.equal(creditOwed({ plate: "", total: 0, bills: [line()], credit: [line({ left_paise: 300 }), line({ left_paise: 200 })] }), 500);
});
