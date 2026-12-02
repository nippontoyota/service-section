export type EntryPurpose = "sales" | "service" | "others";
export const entryPurposes: EntryPurpose[] = ["sales", "service", "others"];
export const purposeLabel: Record<EntryPurpose, string> = { sales: "Sales", service: "Service", others: "Others" };

export type GateEntry = {
  id: string; vehicle: string; purpose: EntryPurpose; entered_at: string;
  logged_by: string | null; logged_by_name: string;
  exited_at: string | null; exited_by: string | null; exited_by_name: string | null;
  gate_pass_id: string | null;
};

// Mirrors gate_vehicle() in SQL: uppercase, strip anything but letters/digits.
export function normalizeVehicle(value: string) {
  const vehicle = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!vehicle || vehicle.length > 15) throw new Error("Enter a valid vehicle registration");
  return vehicle;
}

export function entryPurpose(value: unknown): EntryPurpose {
  if (typeof value !== "string" || !entryPurposes.includes(value as EntryPurpose)) throw new Error("Choose sales, service or others");
  return value as EntryPurpose;
}
