// A customer's own extras, as its Xcelerator account lists them, and how the
// quote card prices them. Every account has its own list in Xcelerator
// (back-office getSelectData, "Extras"), with its own prices: ICATL, for
// example, charges $45 for a dry ice pickup where the ATL rate sheet says
// $25. When the quote's account is known, the extras it has on its list are
// priced from that list instead of the rate sheet; extras that aren't on it
// keep the sheet's price. Nothing here touches the network.

import { formatCents, type QuoteExtra } from "./quote-types";
import type { XceleratorAccount } from "./xcelerator-quote";

/** An extra as getSelectData lists it for an account. */
export type XceleratorExtraRow = {
  ExtraId?: number | null;
  Extra?: string | null;
  /** "U" per unit, "F" flat, "P" / "T" a percentage of the order charge. */
  ValueType?: string | null;
  Amount?: number | null;
  /** Dollars, sent as a string ("100.00"). */
  MinAmount?: string | number | null;
  MaxAmount?: string | number | null;
  /** How many an order or quote has; 0 on an account's plain list. */
  ExtraCount?: number | string | null;
};

export type CustomerExtraType = "unit" | "flat" | "percent";

/** The rate-sheet item a customer extra prices instead. */
export type SheetItem = QuoteExtra | "airportRecovery" | "deliveryAttempt" | "helper" | "return";

export type CustomerExtra = {
  /** Xcelerator's ExtraId. */
  id: number;
  /** As Xcelerator names it, e.g. "Dry Ice PU". */
  name: string;
  type: CustomerExtraType;
  /** Dollars per unit, dollars flat, or a percentage of the transport charge. */
  amount: number;
  /** Dollars; a per-unit extra is never charged less. */
  min: number | null;
  /** Dollars; a per-unit extra is never charged more. */
  max: number | null;
  /** The rate-sheet item it prices instead, when there is one. */
  sheetItem: SheetItem | null;
};

/** One account's extras list. */
export type CustomerExtrasList = {
  accountNo: string;
  companyName: string;
  extras: CustomerExtra[];
};

/** What /api/web-agent/quote/customer answers: the quote's account and its own extras list. */
export type QuoteCustomerLookup = {
  account: XceleratorAccount | null;
  /** Other likely accounts, when the sender's isn't clear. */
  candidates: XceleratorAccount[];
  list: CustomerExtrasList | null;
  /** Why there is no list for the account, when there isn't. */
  reason: string | null;
};

// Which customer extra stands for which rate-sheet item, by its name in
// Xcelerator. Order matters: replenishment is checked before any other dry
// ice extra. Names seen on ICATL: "2nd Counter", "2nd Man", "AttmAirport",
// "AttmFull", "Dry Ice PU", "Hazmat", "Hold n Ship", "Liftgate",
// "Pallet Jack", "Paperwork Faxed/Emai", "Return(50%)".
const SHEET_ITEM_NAMES: [SheetItem, RegExp, CustomerExtraType[]][] = [
  ["dryIceReplenish", /replen/i, ["unit", "flat"]],
  ["dryIcePickup", /dry\s*ice/i, ["unit", "flat"]],
  ["hazmat", /haz\s*mat|hazard/i, ["unit", "flat"]],
  ["secondAirlineCounter", /(2nd|second)\s*(airline\s*)?counter/i, ["unit", "flat"]],
  ["paperworkFaxed", /paperwork|fax|mawb/i, ["unit", "flat"]],
  ["holdOver", /hold\s*(n|and|&|')?\s*ship|hold\s*over/i, ["unit", "flat"]],
  ["liftGate", /lift\s*gate/i, ["unit", "flat"]],
  ["palletJack", /pallet\s*jack/i, ["unit", "flat"]],
  ["airportRecovery", /^(attm|attempt)\.?\s*airport$|airport\s*recovery/i, ["unit", "flat"]],
  ["deliveryAttempt", /^(attm|attempt)\.?\s*full$|full\s*attempt/i, ["percent"]],
  ["helper", /(2nd|second)\s*(man|person)|helper/i, ["unit"]],
  ["return", /^return\b/i, ["percent"]],
];

function money(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value.replace(/[$,\s]/g, "")) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/** An account's extras as the quote card uses them; rows it can't price are left out. */
export function toCustomerExtras(rows: XceleratorExtraRow[]): CustomerExtra[] {
  const extras: CustomerExtra[] = [];
  for (const row of rows) {
    const id = row.ExtraId;
    const name = row.Extra?.trim();
    const type: CustomerExtraType | null =
      row.ValueType === "U" ? "unit" : row.ValueType === "F" ? "flat" : row.ValueType === "P" || row.ValueType === "T" ? "percent" : null;
    const amount = typeof row.Amount === "number" && Number.isFinite(row.Amount) && row.Amount >= 0 ? row.Amount : null;
    if (typeof id !== "number" || !name || !type || amount === null) continue;
    extras.push({ id, name, type, amount, min: money(row.MinAmount), max: money(row.MaxAmount), sheetItem: null });
  }
  // Each rate-sheet item is priced by one extra at most: the first that fits.
  for (const [item, pattern, types] of SHEET_ITEM_NAMES) {
    const match = extras.find((e) => !e.sheetItem && types.includes(e.type) && pattern.test(e.name));
    if (match) match.sheetItem = item;
  }
  return extras;
}

/** The extra on the list that prices a rate-sheet item, if any. */
export function listExtraFor(list: CustomerExtrasList | null, item: SheetItem): CustomerExtra | null {
  return list?.extras.find((e) => e.sheetItem === item) ?? null;
}

const usd = (dollars: number) => formatCents(Math.round(dollars * 100));

/** The extra's price as a CSR reads it: "$27.50/u, $100.00 min", "$45.00", "50% of transport". */
export function customerExtraPrice(extra: CustomerExtra): string {
  if (extra.type === "percent") return `${extra.amount}% of transport`;
  if (extra.type === "flat") return usd(extra.amount);
  return [`${usd(extra.amount)}/u`, extra.min && `${usd(extra.min)} min`, extra.max && `${usd(extra.max)} max`]
    .filter(Boolean)
    .join(", ");
}

/**
 * What a per-unit extra costs for `count` units, in cents: count × amount,
 * raised to the minimum and capped at the maximum. `limited` says when the
 * minimum or maximum decided it.
 */
export function unitExtraCents(extra: CustomerExtra, count: number): { cents: number; limited: "min" | "max" | null } {
  const cents = Math.round((Math.round(count * 100) * Math.round(extra.amount * 100)) / 100);
  if (count <= 0) return { cents: 0, limited: null };
  if (extra.min !== null && cents < Math.round(extra.min * 100)) return { cents: Math.round(extra.min * 100), limited: "min" };
  if (extra.max !== null && cents > Math.round(extra.max * 100)) return { cents: Math.round(extra.max * 100), limited: "max" };
  return { cents, limited: null };
}
