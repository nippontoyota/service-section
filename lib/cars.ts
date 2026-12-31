import { balance, isCancelled, isPaid, isSupportingNote, money, submissionProblem, type DeskBill, type Payment, type Snapshot, type Staff } from "./desk";
import { isBillGroupWaiting, type BillGroup } from "./bill-group";
import { payerBalance, plateKey, releaseCleared, submittedDay, vehicleKey } from "./settlement";
import { arrangementApproved, approvalState } from "./approval";

const day = 86400000;
export const visitGap = 7 * day, longUnpaid = 2 * day;
// Mirrors car_vin() in SQL: a chassis number counts only when all 17 characters were read.
export const carVin = (value: string | null | undefined) => { const v = vehicleKey(value ?? ""); return v.length === 17 ? v : ""; };
const customerOf = (b: DeskBill) => b.customer_id || (b.customer_reference ? "REF:" + b.customer_reference : "NAME:" + vehicleKey(b.customer_name || b.id));
const billTime = (b: DeskBill) => Date.parse(b.uploads?.confirmed_at || b.created_at);

export type Car = { id: string; vin: string; plate: string; name: string; bills: DeskBill[]; at: number };
// One car's bills on one visit, from every department. The VIN decides; without one, the number plate and
// customer; without either, the customer. A new visit starts once the car has left, or after a week.
// Payments and credit do not use this: one car's bills can be owed by different people.
export function groupCars(bills: DeskBill[]): Car[] {
  const plateOf = (b: DeskBill) => { const plate = plateKey(b.vehicle_no_display); return plate ? customerOf(b) + "|" + plate : ""; };
  const byPlate = new Map<string, string>();
  for (const b of bills) if (carVin(b.vin) && plateOf(b) && !byPlate.has(plateOf(b))) byPlate.set(plateOf(b), carVin(b.vin));
  const cars = new Map<string, DeskBill[]>();
  for (const b of bills) {
    const plate = plateOf(b), key = carVin(b.vin) || byPlate.get(plate) || plate || customerOf(b);
    cars.set(key, [...(cars.get(key) ?? []), b]);
  }
  const visits: Car[] = [];
  for (const all of cars.values()) {
    const sorted = [...all].sort((a, b) => billTime(a) - billTime(b) || a.id.localeCompare(b.id));
    let visit: DeskBill[] = [];
    const close = () => {
      if (!visit.length) return;
      const last = (pick: (b: DeskBill) => string) => visit.map(pick).filter(Boolean).at(-1) ?? "";
      visits.push({ id: visit[0].id, vin: last(b => carVin(b.vin)), plate: last(b => plateKey(b.vehicle_no_display) && b.vehicle_no_display), name: last(b => b.customer_name), bills: visit, at: billTime(visit.at(-1)!) });
      visit = [];
    };
    for (const b of sorted) {
      const before = visit.at(-1), together = b.group && visit.some(v => v.group?.id === b.group!.id);
      if (before && !together && (billTime(b) - billTime(before) > visitGap || (before.gate_completed && !b.gate_completed))) close();
      visit.push(b);
    }
    close();
  }
  return visits;
}

// Mirrors group_missing() in SQL: the departments that said they have a bill but have not sent it. When each
// has sent one and the count is still short, any of them may owe another.
export function groupMissing(group: BillGroup, bills: DeskBill[], roleOf: (b: DeskBill) => string | undefined) {
  const here = new Set(bills.filter(b => b.group?.id === group.id && !isCancelled(b)).map(roleOf));
  const missing = group.declared_departments.filter(d => !here.has(d));
  return missing.length ? missing : group.declared_departments;
}

export type StepState = "done" | "now" | "stopped" | "later";
export type CarStep = { name: "Uploaded" | "Approved" | "Paid" | "Left"; state: StepState; note?: string };
export type CarStage = "open" | "ready" | "finished";
export type CarProgress = { steps: CarStep[]; stage: CarStage; due: number };
// A car whose bills are clear but whose exit nobody scanned stops being "ready" after two days: some
// branches do not scan at the gate yet.
export function carProgress(car: Car, payments: Payment[], now: number): CarProgress {
  const live = car.bills.filter(b => !isCancelled(b)), hasVehicle = Boolean(car.vin || car.plate);
  if (!live.length) return { steps: [], stage: "finished", due: 0 };
  const sent = live.filter(b => b.uploads?.confirmed_at), waiting = live.find(isBillGroupWaiting)?.group;
  const cases = live.filter(b => b.settlement && !b.settlement.revoked), billed = live.filter(b => !isSupportingNote(b));
  const uploaded = sent.length === live.length && !waiting, approved = cases.every(b => arrangementApproved(b.settlement));
  const cleared = uploaded && sent.every(b => releaseCleared(b, payments)), left = live.every(b => b.gate_completed);
  const owed = billed.filter(b => !releaseCleared(b, payments));
  const steps: CarStep[] = [{ name: "Uploaded", state: uploaded ? "done" : "now", note: waiting ? `${live.filter(b => b.group?.id === waiting.id).length} of ${waiting.declared_total} bills` : uploaded ? undefined : "Not submitted" }];
  if (cases.length) {
    const returned = cases.some(b => approvalState(b.settlement!) === "returned");
    steps.push({ name: "Approved", state: approved ? "done" : returned ? "stopped" : "now", note: approved ? undefined : returned ? "Returned" : cases.some(b => approvalState(b.settlement!) === "pending") ? "Waiting" : "Not sent" });
  }
  const onCredit = cleared && billed.some(b => !isPaid(b, payments));
  steps.push({ name: "Paid", state: cleared ? "done" : uploaded && approved ? "now" : "later", note: onCredit ? billed.some(b => !isPaid(b, payments) && b.settlement?.kind === "credit") ? "On credit" : "Insurer to pay" : !cleared && billed.length > 1 && owed.length < billed.length ? `${billed.length - owed.length} of ${billed.length}` : undefined });
  if (hasVehicle) steps.push({ name: "Left", state: left ? "done" : cleared ? "now" : "later" });
  return { steps, stage: !cleared ? "open" : left || !hasVehicle || now - lastTouched(live, payments) > longUnpaid ? "finished" : "ready", due: owed.reduce((sum, b) => sum + Math.max(0, payerBalance(b, payments) ?? 0), 0) };
}
const lastTouched = (bills: DeskBill[], payments: Payment[]) => { const ids = new Set(bills.map(b => b.id)); return Math.max(...bills.map(billTime), ...payments.filter(p => ids.has(p.bill_id)).map(p => Date.parse(p.recorded_at || p.occurred_at))); };

export type Need = { id: string; kind: "returned" | "unsent" | "submit" | "blocked" | "waiting" | "unpaid"; bill: DeskBill; title: string; detail: string; group?: BillGroup };
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const order: Need["kind"][] = ["returned", "blocked", "submit", "unsent", "waiting", "unpaid"];
// Only what this person's own bills are stuck on, each with one thing to do about it.
export function advisorNeeds(cars: Car[], snapshot: Pick<Snapshot, "bills" | "payments">, me: Pick<Staff, "id">, roleOf: (b: DeskBill) => string | undefined, departments: Record<string, string>, now: number): Need[] {
  const needs: Need[] = [], seen = new Set<string>();
  const once = (id: string) => !seen.has(id) && Boolean(seen.add(id));
  for (const car of cars) {
    const who = car.plate || car.name || "Customer not read", mine = car.bills.filter(b => b.uploaded_by === me.id && !isCancelled(b)), unpaid: DeskBill[] = [];
    for (const b of mine) {
      const ref = b.invoice_reference || "Bill", s = b.settlement && !b.settlement.revoked ? b.settlement : null, state = s && approvalState(s), problem = submissionProblem(b);
      if (state === "returned") { if (once(s!.id)) needs.push({ id: s!.id, kind: "returned", bill: b, title: `${who}: ${s!.kind} request returned`, detail: s!.return_reason || ref }); continue; }
      if (!b.uploads?.confirmed_at) { needs.push({ id: b.id, kind: problem ? "blocked" : "submit", bill: b, title: `${who}: ${problem ? "cannot be submitted" : "uploaded, not submitted"}`, detail: problem || ref }); continue; }
      if (state === "draft") { if (once(s!.id)) needs.push({ id: s!.id, kind: "unsent", bill: b, title: `${who}: ${s!.kind} request not sent`, detail: ref }); continue; }
      if (isBillGroupWaiting(b)) {
        if (once(b.group!.id)) needs.push({ id: b.group!.id, kind: "waiting", bill: b, group: b.group!, title: `${who}: waiting for the ${groupMissing(b.group!, snapshot.bills, roleOf).map(d => departments[d] || d).join(" or ")} bill`, detail: "The cashier cannot collect until it is uploaded." });
        continue;
      }
      if (!isSupportingNote(b) && !b.gate_completed && !releaseCleared(b, snapshot.payments) && now - billTime(b) > longUnpaid) unpaid.push(b);
    }
    if (unpaid.length) {
      const first = unpaid.reduce((a, b) => billTime(a) <= billTime(b) ? a : b), pending = unpaid.some(b => b.settlement && !arrangementApproved(b.settlement));
      needs.push({ id: first.id, kind: "unpaid", bill: first, title: `${who}: ${pending ? "waiting for approval" : "unpaid"} for ${plural(Math.floor((now - billTime(first)) / day), "day")}`, detail: `${money(unpaid.reduce((sum, b) => sum + Math.max(0, payerBalance(b, snapshot.payments) ?? 0), 0))} · ${unpaid.length > 1 ? plural(unpaid.length, "bill") : first.invoice_reference || "Bill"}` });
    }
  }
  return needs.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || billTime(a.bill) - billTime(b.bill));
}

export type CarFilter = CarStage | "all";
export const carFilterLabels: Record<CarFilter, string> = { open: "In progress", ready: "Ready to leave", finished: "Finished", all: "All" };
export type CarCard = Car & CarProgress;
// This person's cars, newest first. Accessories bills wait longest to be paid, so that department's
// unpaid cars come oldest first.
export function advisorCars(cars: Car[], payments: Payment[], me: Pick<Staff, "id" | "role">, now: number): CarCard[] {
  const cards = cars.filter(c => c.bills.some(b => b.uploaded_by === me.id)).map(c => ({ ...c, ...carProgress(c, payments, now) }));
  return cards.sort((a, b) => me.role === "accessories" && (a.stage === "open") !== (b.stage === "open") ? (a.stage === "open" ? -1 : 1)
    : me.role === "accessories" && a.stage === "open" ? a.at - b.at : b.at - a.at);
}
export const carMatches = (car: Car, query: string) => { const q = query.trim().toLowerCase(); return !q || car.bills.some(b => [b.token_number, b.customer_name, b.customer_reference, b.vehicle_no_display, b.vin, b.invoice_reference, b.job_card_reference].some(v => v?.toLowerCase().includes(q))); };
// One person's own bills submitted today. "Unpaid" is what the customer still has to pay the cashier, as on the
// car cards; approved credit and the insurer's share are counted apart.
export function myDay(bills: DeskBill[], payments: Payment[], me: Pick<Staff, "id">, today: string) {
  const mine = bills.filter(b => b.uploaded_by === me.id && !isCancelled(b) && submittedDay(b)), sent = mine.filter(b => submittedDay(b) === today);
  const owing = (list: DeskBill[]) => list.filter(b => !isSupportingNote(b) && !releaseCleared(b, payments)), sum = (list: DeskBill[], of: (b: DeskBill) => number | null) => list.reduce((total, b) => total + Math.max(0, of(b) ?? 0), 0);
  const due = (b: DeskBill) => payerBalance(b, payments), earlier = owing(mine.filter(b => submittedDay(b) < today));
  return { bills: sent.sort((a, b) => billTime(b) - billTime(a)), billed: sum(sent, b => b.amount_paise), unpaid: sum(owing(sent), due), onCredit: sum(sent.filter(b => releaseCleared(b, payments)), b => balance(b, payments)), earlier: { count: earlier.length, unpaid: sum(earlier, due) } };
}
// The open group a new bill will join by itself, so the advisor need not say what the others are.
export function waitingGroupFor(bill: DeskBill, bills: DeskBill[]) {
  const vin = carVin(bill.vin), plate = vehicleKey(bill.vehicle_no_display), customer = bill.customer_id || "";
  return bills.find(b => b.id !== bill.id && isBillGroupWaiting(b) && !isCancelled(b) && ((vin && carVin(b.vin) === vin && billTime(bill) - billTime(b) <= visitGap) || (customer && plate && b.group!.customer_id === customer && b.group!.vehicle === plate)))?.group ?? null;
}
