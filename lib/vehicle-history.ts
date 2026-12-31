import type { Role } from "./desk";
import { plateKey } from "./settlement";

export type HistoryLine = { id: string; reference: string | null; vehicle: string; name: string; at: string; role: Role; mine: boolean; amount_paise: number | null; left_paise: number | null; customer_left_paise: number | null; kind: "credit" | "insurance" | null; approved: boolean; due_date: string | null };
export type VehicleHistory = { plate: string; total: number; bills: HistoryLine[]; credit: HistoryLine[] };

// The same limit as app_vehicle_history() in SQL: a part of a plate must not list other people's customers.
export const fullPlate = (value: string) => { const plate = plateKey(value); return plate.length >= 6 ? plate : ""; };
export function historyState(line: HistoryLine): string {
  if (line.amount_paise === null) return "No amount stated";
  if (!line.left_paise) return "Paid in full";
  if (line.kind && !line.approved) return "Not approved yet";
  if (line.kind === "credit") return "On credit";
  if (line.kind === "insurance") return line.customer_left_paise ? "Customer share due" : "Insurer to pay";
  return "Not paid";
}
export const creditOwed = (history: VehicleHistory) => history.credit.reduce((sum, line) => sum + (line.left_paise ?? 0), 0);
