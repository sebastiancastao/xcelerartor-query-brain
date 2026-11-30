// Prices a shipment on Quote Engine's ATL rate sheet, run in-process
// (src/lib/atl-rates.ts) rather than over the Quote Engine API, so no key or
// network call is needed. Read-only: nothing is saved and no order is created.
//
// When the quote's Xcelerator account is known, its own rates are used:
// Xcelerator's one-way base from the account's pricing scheme replaces the
// sheet's (trip percentages and extra delivery attempts follow it), and the
// account's extras list prices the extras it has (customer-extras.ts). The
// rate sheet still prices waiting, weight and calendar charges and any extra
// the account doesn't list, and the fuel surcharge is worked out on top the
// same way the sheet does it. atl-rates.ts itself stays Quote Engine's copy,
// unedited.

import { RateError, blankAtlPricing, calculateAtlRate, type Charge } from "./atl-rates";
import {
  customerExtraPrice,
  listExtraFor,
  unitExtraCents,
  type CustomerExtra,
  type CustomerExtrasList,
} from "./customer-extras";
import {
  QUOTE_EXTRAS,
  TRIPS,
  VEHICLE_CLASSES,
  easternWallClockToIso,
  formatCents,
  type ChosenCustomerExtra,
  type QuoteInputs,
  type QuoteResult,
  type XceleratorBaseRate,
} from "./quote-types";

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function readAccountNo(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const accountNo = value.trim();
  return /^[A-Za-z0-9_.-]{1,20}$/.test(accountNo) ? accountNo : null;
}

function readChosenExtras(value: unknown): ChosenCustomerExtra[] {
  if (!Array.isArray(value)) return [];
  const chosen = new Map<number, number>();
  for (const item of value.slice(0, 50)) {
    const r = item as Record<string, unknown> | null;
    if (!r || !Number.isInteger(r.id) || (r.id as number) <= 0) continue;
    if (!finite(r.count) || r.count <= 0 || r.count > 1000) continue;
    chosen.set(r.id as number, Math.round(r.count * 100) / 100);
  }
  return [...chosen].map(([id, count]) => ({ id, count }));
}

/** Quote inputs as a page sent them, or null when malformed. The rate sheet checks ranges; this only checks the shape. */
export function readQuoteInputs(value: unknown): QuoteInputs | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!VEHICLE_CLASSES.includes(v.vehicleClass as QuoteInputs["vehicleClass"])) return null;
  if (!TRIPS.includes(v.trip as QuoteInputs["trip"])) return null;
  if (!finite(v.miles) || !finite(v.weight) || !finite(v.fuelPercent)) return null;
  if (v.fuelBasis !== "transport" && v.fuelBasis !== "subtotal") return null;
  if (typeof v.pickupStart !== "string" || typeof v.deliveryEnd !== "string") return null;
  const accountNo = readAccountNo(v.accountNo);
  return {
    vehicleClass: v.vehicleClass as QuoteInputs["vehicleClass"],
    miles: v.miles,
    weight: v.weight,
    vehicleCapacityLb: finite(v.vehicleCapacityLb) ? v.vehicleCapacityLb : null,
    pickupStart: v.pickupStart,
    deliveryEnd: v.deliveryEnd,
    fuelPercent: v.fuelPercent,
    fuelBasis: v.fuelBasis,
    trip: v.trip as QuoteInputs["trip"],
    extras: Array.isArray(v.extras) ? QUOTE_EXTRAS.filter((extra) => (v.extras as unknown[]).includes(extra)) : [],
    dryIcePounds: finite(v.dryIcePounds) ? v.dryIcePounds : 0,
    pickupWaitMinutes: finite(v.pickupWaitMinutes) ? v.pickupWaitMinutes : 0,
    deliveryWaitMinutes: finite(v.deliveryWaitMinutes) ? v.deliveryWaitMinutes : 0,
    additionalDeliveryAttempts: finite(v.additionalDeliveryAttempts) ? v.additionalDeliveryAttempts : 0,
    airportRecoveryAttempts: finite(v.airportRecoveryAttempts) ? v.airportRecoveryAttempts : 0,
    helperHours: finite(v.helperHours) ? v.helperHours : 0,
    helperHourlyRate: finite(v.helperHourlyRate) ? v.helperHourlyRate : null,
    accountNo,
    // Extras from a list only count with the account whose list they are on.
    customerExtras: accountNo ? readChosenExtras(v.customerExtras) : [],
  };
}

/** A quote that could not be priced. `status` is the HTTP status to answer with. */
export class QuoteEngineError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Prices a shipment on the rate sheet, with the extras on `list` (the
 * account's own extras list, read by the server) priced from it. Read-only:
 * no quote is saved and no order is created.
 */
export function calculateQuote(
  inputs: QuoteInputs,
  list: CustomerExtrasList | null = null,
  base: XceleratorBaseRate | null = null,
): QuoteResult {
  const start = easternWallClockToIso(inputs.pickupStart);
  const end = easternWallClockToIso(inputs.deliveryEnd);
  if (!start || !end) throw new QuoteEngineError(400, "Set the pickup start and delivery end.");
  for (const read of [list, base]) {
    if (read && read.accountNo.toLowerCase() !== (inputs.accountNo ?? "").toLowerCase()) {
      throw new QuoteEngineError(409, `The rates read are ${read.accountNo}'s, not ${inputs.accountNo ?? "no account"}'s.`);
    }
  }

  // Rate-sheet extras the account lists are priced from its list, so the sheet leaves them out.
  const onList = (item: Parameters<typeof listExtraFor>[1]) => listExtraFor(list, item);
  const recovery = onList("airportRecovery");
  const attempt = onList("deliveryAttempt");
  const helper = onList("helper");
  const sheetExtras = inputs.extras.filter((extra) => !onList(extra));
  const extras = Object.fromEntries(QUOTE_EXTRAS.map((extra) => [extra, sheetExtras.includes(extra)]));
  const pricing = {
    ...blankAtlPricing(),
    ...extras,
    vehicleClass: inputs.vehicleClass,
    miles: inputs.miles,
    vehicleCapacityLb: inputs.vehicleCapacityLb,
    fuelPercent: inputs.fuelPercent,
    fuelBasis: inputs.fuelBasis,
    trip: inputs.trip,
    // The 150% round-trip rate only applies when freight rides both ways,
    // which is what the round-trip option on the quote card says.
    loadedBothWays: inputs.trip === "roundtrip",
    dryIcePounds: inputs.dryIcePounds,
    pickupWaitMinutes: inputs.pickupWaitMinutes,
    deliveryWaitMinutes: inputs.deliveryWaitMinutes,
    additionalDeliveryAttempts: attempt ? 0 : inputs.additionalDeliveryAttempts,
    airportRecoveryAttempts: recovery ? 0 : inputs.airportRecoveryAttempts,
    helperHours: helper ? 0 : inputs.helperHours,
    helperHourlyRateCents:
      helper || inputs.helperHourlyRate === null ? null : Math.round(inputs.helperHourlyRate * 100),
  };

  try {
    if (!list && !base) {
      const { charges, snapshot } = calculateAtlRate(pricing, { weight: inputs.weight, start, end });
      return {
        totalCents: snapshot.totalCents,
        currency: "USD",
        charges: charges.map(({ description, quantity, rateCents }) => ({ description, quantity, rateCents })),
        warnings: snapshot.warnings,
        priceList: null,
        baseRate: null,
      };
    }
    return withAccountRates(inputs, list, base, pricing, { weight: inputs.weight, start, end });
  } catch (err) {
    // The rate sheet's own rule messages ("Enter the actual vehicle cargo capacity…") go to the CSR as-is.
    if (err instanceof RateError) throw new QuoteEngineError(400, err.message);
    throw err;
  }
}

/**
 * The sheet's charges without fuel, with the account's own rates in: the
 * one-way base Xcelerator rates from the account's pricing scheme in place of
 * the sheet's (trip percentages and extra delivery attempts follow it), and
 * the extras on the account's list priced from it. The fuel surcharge goes on
 * top, worked out as atl-rates.ts does: a percentage of the transport
 * charges (trip plus extra delivery attempts) or of the pre-fuel subtotal.
 */
function withAccountRates(
  inputs: QuoteInputs,
  list: CustomerExtrasList | null,
  base: XceleratorBaseRate | null,
  pricing: Record<string, unknown>,
  shipment: { weight: number; start: string; end: string },
): QuoteResult {
  if (inputs.fuelPercent < 0 || inputs.fuelPercent > 1000) {
    throw new QuoteEngineError(400, "Enter a valid confirmed fuel surcharge percentage (0–1000).");
  }
  // Fuel is left to the end, once the account's rates are in.
  const { charges: sheetCharges, snapshot } = calculateAtlRate(
    { ...pricing, fuelPercent: 0, fuelBasis: null },
    shipment,
  );
  const charges: Line[] = [...sheetCharges];
  const tag = `${list?.accountNo ?? inputs.accountNo} list`;
  const usd = (cents: number) => formatCents(cents);
  let transportCents = snapshot.transportCents;
  const oneWayBaseCents = base?.cents ?? snapshot.oneWayBaseCents;
  if (base) {
    // The trip line comes first on the sheet; it and the sheet's own extra-attempt lines take the account's base.
    const percent = inputs.trip === "roundtrip" ? 150 : inputs.trip === "return" ? 50 : 100;
    const tripCents = Math.round((base.cents * percent) / 100);
    const what = inputs.trip === "roundtrip" ? "Roundtrip · 150%" : inputs.trip === "return" ? "Return · 50%" : "One-way transport";
    transportCents = tripCents;
    for (const [i, c] of charges.entries()) {
      if (i === 0 && /^(One-way transport|Roundtrip|Return)/.test(c.description)) {
        charges[i] = {
          description: `${what} · ${inputs.miles} mi · ${base.accountNo}'s "${base.scheme}" rate in Xcelerator${percent !== 100 ? ` of ${usd(base.cents)} base` : ""}`,
          quantity: 1,
          rateCents: tripCents,
        };
      } else if (/^Additional full delivery attempt/.test(c.description)) {
        charges[i] = { ...c, description: `Additional full delivery attempt · one-way base (${base.scheme})`, rateCents: base.cents };
        transportCents += base.cents * c.quantity;
      }
    }
    // The account discount Xcelerator gives with the base, as its own line the way Order Entry keeps
    // it (ClientDiscountAmt, added as it comes); the fuel surcharge on transport doesn't include it.
    if (base.adjustmentCents) {
      charges.splice(1, 0, { description: `Account adjustment · ${base.accountNo}'s discount field in Xcelerator`, quantity: 1, rateCents: base.adjustmentCents });
    }
  }
  const lines: Line[] = [];
  const add = (description: string, rateCents: number, quantity: number, listExtra: Line["listExtra"]) => {
    if (rateCents > 0 && quantity > 0) lines.push({ description, quantity, rateCents, listExtra });
  };

  /**
   * A per-unit, flat or percentage extra for `count` units (1 for flat and
   * percentage ones), tagged with the extra and count Xcelerator keeps for it
   * (as Order Entry does: units for a per-unit extra, 1 otherwise).
   */
  const addExtra = (extra: CustomerExtra, count: number, what = extra.name) => {
    if (count <= 0) return;
    const once = { id: extra.id, count: 1 };
    if (extra.type === "flat") return add(`${what} · ${tag}`, Math.round(extra.amount * 100), 1, once);
    if (extra.type === "percent") {
      return add(
        `${what} · ${extra.amount}% of transport charges (${usd(transportCents)}) · ${tag}`,
        Math.round((transportCents * Math.round(extra.amount * 100)) / 10000),
        1,
        once,
      );
    }
    const units = { id: extra.id, count };
    const { cents, limited } = unitExtraCents(extra, count);
    if (!limited && Number.isInteger(count)) {
      return add(`${what} · ${usd(Math.round(extra.amount * 100))}/u · ${tag}`, Math.round(extra.amount * 100), count, units);
    }
    add(
      `${what} · ${count} × ${usd(Math.round(extra.amount * 100))}${limited ? ` · ${usd(cents)} ${limited === "min" ? "minimum" : "maximum"}` : ""} · ${tag}`,
      cents,
      1,
      units,
    );
  };

  // Extra delivery attempts are part of the transport charge, as on the sheet (and fuel follows them).
  const attempt = listExtraFor(list, "deliveryAttempt");
  if (attempt && inputs.additionalDeliveryAttempts > 0) {
    const extra = attempt;
    const each = Math.round((oneWayBaseCents * Math.round(extra.amount * 100)) / 10000);
    if (each > 0) {
      // Saved as the order charge in Xcelerator: the description starts like the sheet's.
      charges.splice(1, 0, {
        description: `Additional full delivery attempt · ${extra.amount}% of one-way base (${extra.name}, ${tag})`,
        quantity: inputs.additionalDeliveryAttempts,
        rateCents: each,
      });
      transportCents += each * inputs.additionalDeliveryAttempts;
    }
  }

  for (const item of inputs.extras) {
    const extra = listExtraFor(list, item);
    if (extra) addExtra(extra, 1);
  }
  const recovery = listExtraFor(list, "airportRecovery");
  if (recovery) addExtra(recovery, inputs.airportRecoveryAttempts, `Airport recovery attempt (${recovery.name})`);
  const helper = listExtraFor(list, "helper");
  if (helper && inputs.helperHours > 0) {
    addExtra(helper, inputs.helperHours, `Second person · ${inputs.helperHours} hr (${helper.name})`);
  }
  for (const chosen of list ? inputs.customerExtras : []) {
    const extra = list!.extras.find((e) => e.id === chosen.id);
    if (!extra) {
      throw new QuoteEngineError(409, `An extra picked on the card is no longer on ${list!.accountNo}'s list in Xcelerator. Untick it and recalculate.`);
    }
    // A rate-sheet item on the list is priced through its own field on the card, never twice.
    if (extra.sheetItem) continue;
    addExtra(extra, extra.type === "unit" ? chosen.count : 1);
  }
  charges.push(...lines);

  const subtotal = charges.reduce((sum, c) => sum + c.quantity * c.rateCents, 0);
  const fuelBasisCents = inputs.fuelBasis === "subtotal" ? subtotal : transportCents;
  const fuelCents = Math.round((fuelBasisCents * Math.round(inputs.fuelPercent * 100)) / 10000);
  if (fuelCents > 0) {
    charges.push({
      description: `Fuel surcharge · ${inputs.fuelPercent}% of ${inputs.fuelBasis === "subtotal" ? "pre-fuel subtotal" : "transport charges"} (${usd(fuelBasisCents)})`,
      quantity: 1,
      rateCents: fuelCents,
    });
  }
  const totalCents = subtotal + fuelCents;
  if (!Number.isSafeInteger(totalCents) || totalCents > 100_000_000) {
    throw new QuoteEngineError(400, "Quote total exceeds $1,000,000. Request a separate quote.");
  }

  const warnings = [...snapshot.warnings];
  const ret = listExtraFor(list, "return");
  if (list && inputs.trip === "return" && ret && ret.amount !== 50) {
    warnings.push(
      `${list.accountNo}'s list prices a return at ${customerExtraPrice(ret)} (${ret.name}); the quote uses the rate sheet's 50%.`,
    );
  }
  return {
    totalCents,
    currency: "USD",
    charges: charges.map(({ description, quantity, rateCents, listExtra }) =>
      listExtra ? { description, quantity, rateCents, listExtra } : { description, quantity, rateCents },
    ),
    warnings,
    priceList: list ? { accountNo: list.accountNo, companyName: list.companyName } : null,
    baseRate: base ? { accountNo: base.accountNo, scheme: base.scheme, cents: base.cents } : null,
  };
}

/** A charge line, with the customer's extra it prices when it is one. */
type Line = Charge & { listExtra?: { id: number; count: number } };
