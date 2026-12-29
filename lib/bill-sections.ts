import { groupCustomers, indiaDate, isCancelled, isPaid, isSupportingNote, type DeskBill, type Payment } from "./desk";
import { submittedDay } from "./settlement";

export type BillSection = "today" | "pastPending" | "pastCompleted";
export const billSectionLabels: Record<BillSection, string> = {
  today: "Today's bills",
  pastPending: "Past days — pending",
  pastCompleted: "Past days — completed",
};

// Nothing more to do on this bill: paid, cancelled, or a note that never needed a payment.
const isFinished = (bill: DeskBill, payments: Payment[]) => isPaid(bill, payments) || isSupportingNote(bill) || isCancelled(bill);

export type AllBillsView = "today_pending" | "past_pending" | "today_all" | "completed" | "all";
export const allBillsViewLabels: Record<AllBillsView, string> = { today_pending: "Today's pending", past_pending: "Past pending", today_all: "Today's all", completed: "Completed", all: "All bills" };
// Every bill is in exactly one of the two pending views or in completed, whatever day it was
// submitted, so a bill paid on its first day counts as completed straight away.
export function dashboardViews(bills: DeskBill[], payments: Payment[]): Record<AllBillsView, DeskBill[]> {
  const today = indiaDate();
  const isToday = (b: DeskBill) => ["", today].includes(submittedDay(b));
  const pending = bills.filter(b => !isFinished(b, payments));
  return {
    today_pending: pending.filter(isToday),
    past_pending: pending.filter(b => !isToday(b)),
    today_all: bills.filter(isToday),
    completed: bills.filter(b => isFinished(b, payments)),
    all: bills,
  };
}

export function sectionBills(bills: DeskBill[], payments: Payment[]) {
  const today = indiaDate();
  const current: DeskBill[] = [], pastPending: DeskBill[] = [], pastCompleted: DeskBill[] = [];
  for (const bill of bills) {
    const day = submittedDay(bill);
    if (day === "" || day === today) { current.push(bill); continue; }
    (isFinished(bill, payments) ? pastCompleted : pastPending).push(bill);
  }
  // Newest submission day first, so the most recent outstanding work surfaces at the top.
  pastPending.sort((a, b) => submittedDay(b).localeCompare(submittedDay(a)) || a.id.localeCompare(b.id));
  return {
    today: groupCustomers(current),
    pastPending: groupCustomers(pastPending),
    pastCompleted: groupCustomers(pastCompleted),
  };
}
