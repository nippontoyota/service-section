import type { SettlementDetails } from "./settlement";

export type Employee = { id: string; name: string; department: string; branch: string };
// Mirrors employee_key() in SQL.
export const employeeKey = (value?: string) => (value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export const looksLikeLogin = (id: string) => /^\d{6,}$/.test(id);
const demoEmployees: Employee[] = [
  { id: "101", name: "Demo Manager", department: "Service", branch: "Demo Branch" },
  { id: "IMR101", name: "Demo Trainee", department: "Sales", branch: "Demo Branch" },
];
export const findDemoEmployee = (id: string) => demoEmployees.find(e => e.id === employeeKey(id)) || null;
// Mirrors validate_approval() in SQL: credit needs the Nippon employee who answers for the money.
export function employeeProblem(d: SettlementDetails) {
  const id = employeeKey(d.employeeId);
  if (!id) return "Enter the Nippon employee ID of the person responsible for the money";
  if (d.employeeListed) return "";
  if (looksLikeLogin(id)) return "That looks like a BillDesk login number. Enter the short Nippon employee ID instead";
  return d.employeeName?.trim() ? "" : "This employee ID is not on the list. Enter the person's full name as well";
}
// Mirrors app_approval_action() in SQL, for the local demo workspace.
export function demoResponsible(d: SettlementDetails, before?: SettlementDetails): SettlementDetails {
  const id = employeeKey(d.employeeId);
  if (id && before?.employeeListed && before.employeeId === id) return { employeeId: id, employeeName: before.employeeName, employeeDepartment: before.employeeDepartment, employeeBranch: before.employeeBranch, employeeListed: true };
  const found = findDemoEmployee(id);
  return found ? { employeeId: found.id, employeeName: found.name, employeeDepartment: found.department, employeeBranch: found.branch, employeeListed: true }
    : { employeeId: id, employeeName: d.employeeName?.trim(), employeeListed: false };
}
