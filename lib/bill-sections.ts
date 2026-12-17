import { groupCustomers, indiaDate, isCancelled, isPaid, isSupportingNote, type DeskBill, type Payment } from "./desk";
import { submittedDay } from "./settlement";

export type BillSection = "today" | "pastPending" | "pastCompleted";
export const billSectionLabels: Record<BillSection, string> = {
  today: "Today's bills",
  pastPending: "Past days — pending",
  pastCompleted: "Past days — completed",
};

export function sectionBills(bills: DeskBill[], payments: Payment[]) {
  const today = indiaDate();
  const current: DeskBill[] = [], pastPending: DeskBill[] = [], pastCompleted: DeskBill[] = [];
  for (const bill of bills) {
    const day = submittedDay(bill);
    if (day === "" || day === today) { current.push(bill); continue; }
    (isPaid(bill, payments) || isSupportingNote(bill) || isCancelled(bill) ? pastCompleted : pastPending).push(bill);
  }
  // Newest submission day first, so the most recent outstanding work surfaces at the top.
  pastPending.sort((a, b) => submittedDay(b).localeCompare(submittedDay(a)) || a.id.localeCompare(b.id));
  return {
    today: groupCustomers(current),
    pastPending: groupCustomers(pastPending),
    pastCompleted: groupCustomers(pastCompleted),
  };
}
