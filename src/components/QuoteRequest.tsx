"use client";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { InquiryEmail } from "@/lib/agent";
import { insertIntoMissiveReply, openLinkInNewTab } from "@/components/MissiveEmailSense";
import { XceleratorQuoteSave, accountLabel } from "@/components/XceleratorQuoteSave";
import {
  customerExtraPrice,
  listExtraFor,
  type CustomerExtrasList,
  type QuoteCustomerLookup,
} from "@/lib/customer-extras";
import {
  BOX_TRUCK_ONLY_EXTRAS,
  DEFAULT_FUEL_SURCHARGES,
  QUOTE_EXTRAS,
  QUOTE_EXTRA_LABELS,
  QUOTE_FIELD_LABELS,
  TRIPS,
  TRIP_LABELS,
  VEHICLE_CAPACITY_LB,
  VEHICLE_CLASSES,
  VEHICLE_LABELS,
  VEHICLE_SHEET_NOTES,
  assumedDeliveryEnd,
  formatCents,
  pickVehicle,
  routeAddress,
  toEasternWallClock,
  type FuelBasis,
  type FuelSurchargeDefaults,
  type FuelSurchargeEntry,
  type LoadForSizing,
  type QuoteExtra,
  type QuoteField,
  type QuoteInputs,
  type QuoteRequestDetection,
  type QuoteResult,
  type Trip,
  type VehicleClass,
} from "@/lib/quote-types";
import type { XceleratorAccount, XceleratorFuelSurcharges } from "@/lib/xcelerator-quote";

type Form = {
  pickupAddress: string;
  deliveryAddress: string;
  vehicleClass: VehicleClass | "";
  miles: string;
  weight: string;
  capacity: string;
  pickupStart: string;
  deliveryEnd: string;
  fuelPercent: string;
  fuelBasis: FuelBasis | "";
  trip: Trip;
  extras: QuoteExtra[];
  dryIcePounds: string;
  pickupWait: string;
  deliveryWait: string;
  deliveryAttempts: string;
  recoveryAttempts: string;
  /** A second person (helper or team driver); the sheet prices it by quote only, box truck only. */
  helper: boolean;
  helperHours: string;
  helperRate: string;
  /** Extras from the customer's own Xcelerator list beyond the rate-sheet items: ExtraId → how many ("1" for a ticked one). */
  customerExtras: Record<number, string>;
  // Which values were worked out rather than stated by the email or typed by
  // the CSR; worked-out ones follow the inputs they depend on.
  /** Picked by the sizing rules; re-picked when the weight changes. */
  vehicleAuto: boolean;
  /** The vehicle's standard (or saved) capacity, not typed on this card; follows the vehicle. */
  capacityAuto: boolean;
  /**
   * Not typed on this card: Xcelerator's current fuel surcharge for the
   * vehicle once read, else the default for the vehicle; follows the vehicle.
   */
  fuelAuto: boolean;
  /** The AI's estimate from the items the email describes. */
  weightAuto: boolean;
  pickupAuto: boolean;
  /** Set from the pickup time and drive time; follows both. */
  deliveryAuto: boolean;
  /** Google Maps' drive time for the route, once looked up. */
  driveMinutes: number | null;
};

type CalcState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      quote: QuoteResult;
      reply: string;
      /** What it was priced with, so a save to Xcelerator stores exactly this quote. */
      inputs: QuoteInputs;
      pickupAddress: string | null;
      deliveryAddress: string | null;
      seq: number;
    };

type MilesState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; minutes: number | null };

type InsertState = { status: "idle" } | { status: "inserting" } | { status: "inserted" } | { status: "error"; message: string };

type FuelState =
  | { status: "loading" }
  | { status: "ready"; table: XceleratorFuelSurcharges }
  /** Xcelerator has none, isn't connected, or didn't answer: the default for the vehicle is used. */
  | { status: "unavailable"; message: string };

/**
 * The customer the quote is for: its Xcelerator account, whose own extras
 * list prices the extras it has (every account has its own prices), and
 * where the quote is saved.
 */
type CustomerState =
  | { status: "loading" }
  /** The back office isn't connected here: everything is priced on the rate sheet and no account is shown. */
  | { status: "unavailable" }
  | {
      status: "ready";
      account: XceleratorAccount | null;
      /** Likely accounts to pick from, when the sender's isn't clear. */
      candidates: XceleratorAccount[];
      /** Matched from the sender's email address rather than picked on the card. */
      auto: boolean;
      list: CustomerExtrasList | null;
      listLoading: boolean;
      /** Why there is no account or list, when there isn't. */
      message: string | null;
    };

/**
 * Whether the card offers an extra for this vehicle: lift gates and pallet
 * jacks are box-truck extras, so smaller orders don't show them, even when
 * the customer's own list prices them (Brett, 2026-11-30: "no box truck
 * related extras on the smaller orders").
 */
function extraOffered(extra: QuoteExtra, boxTruck: boolean): boolean {
  return boxTruck || !BOX_TRUCK_ONLY_EXTRAS.includes(extra);
}

/** The fuel surcharge for a vehicle: Xcelerator's current one, else the default. */
function fuelChoice(
  vehicleClass: VehicleClass | "",
  table: XceleratorFuelSurcharges | null,
  defaults: FuelSurchargeDefaults,
): { entry: FuelSurchargeEntry; fromXcelerator: boolean } | null {
  if (!vehicleClass) return null;
  const current = table?.byVehicle[vehicleClass];
  return current ? { entry: current, fromXcelerator: true } : { entry: defaults[vehicleClass], fromXcelerator: false };
}

function isFuelDefaults(value: unknown): value is FuelSurchargeDefaults {
  if (!value || typeof value !== "object") return false;
  return VEHICLE_CLASSES.every((v) => {
    const entry = (value as Record<string, Partial<FuelSurchargeEntry> | undefined>)[v];
    return (
      typeof entry?.percent === "number" &&
      Number.isFinite(entry.percent) &&
      entry.percent >= 0 &&
      (entry.basis === "transport" || entry.basis === "subtotal") &&
      typeof entry.name === "string"
    );
  });
}

// A capacity a CSR entered that differs from the standard one for the vehicle
// is kept in this browser. (The fuel surcharge used to be kept too; it now
// comes from Xcelerator or the per-vehicle default, so a gas figure can't
// follow a CSR onto a box truck.)
type SavedDefaults = { capacity?: Partial<Record<VehicleClass, string>> };
const DEFAULTS_KEY = "web-agent.quote-defaults";

function loadDefaults(): SavedDefaults {
  try {
    const value = JSON.parse(window.localStorage.getItem(DEFAULTS_KEY) ?? "{}") as SavedDefaults | null;
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function saveDefaults(form: Form): void {
  try {
    const saved = loadDefaults();
    const capacity = { ...saved.capacity };
    if (form.vehicleClass && form.vehicleClass !== "box-truck") {
      const value = form.capacity.trim();
      if (value && Number(value) !== VEHICLE_CAPACITY_LB[form.vehicleClass]) capacity[form.vehicleClass] = value;
      else delete capacity[form.vehicleClass];
    }
    const next: SavedDefaults = { capacity };
    window.localStorage.setItem(DEFAULTS_KEY, JSON.stringify(next));
  } catch {
    // Storage can be blocked inside an iframe; the CSR just retypes the values.
  }
}

function num(value: string): number | null {
  if (!value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * The inputs to price, or the names of the fields still to fill in. With the
 * customer's extras `list`, its extras are priced from it (the server reads
 * the list again; the card only says which account and what was picked).
 */
function buildInputs(form: Form, list: CustomerExtrasList | null): { inputs: QuoteInputs } | { missing: string[] } {
  const miles = num(form.miles);
  const weight = num(form.weight);
  const fuelPercent = num(form.fuelPercent);
  const capacity = num(form.capacity);
  const boxTruck = form.vehicleClass === "box-truck";
  // A second person on the customer's list has its own price and no vehicle rule.
  const listHelper = listExtraFor(list, "helper");
  const missing: string[] = [];
  if (!form.vehicleClass) missing.push("vehicle");
  if (miles === null) missing.push("route miles");
  if (weight === null) missing.push("weight");
  if (!boxTruck && !capacity) missing.push("vehicle capacity");
  if (!form.pickupStart) missing.push("pickup start");
  if (!form.deliveryEnd) missing.push("delivery by");
  if (fuelPercent === null) missing.push("fuel surcharge %");
  if (!form.fuelBasis) missing.push("fuel surcharge basis");
  const helperHours = form.helper ? num(form.helperHours) : 0;
  const helperRate = form.helper && !listHelper ? num(form.helperRate) : null;
  if (form.helper) {
    if (!boxTruck && !listHelper) missing.push("a box truck (the sheet offers a second person with box trucks only)");
    if (!helperHours) missing.push("helper hours");
    if (!helperRate && !listHelper) missing.push("helper hourly rate (priced by quote)");
  }
  const customerExtras = list
    ? Object.entries(form.customerExtras).flatMap(([id, value]) => {
        const extra = list.extras.find((e) => e.id === Number(id));
        const count = num(value);
        if (!extra || extra.sheetItem || !count) return [];
        return [{ id: extra.id, count: extra.type === "unit" ? count : 1 }];
      })
    : [];
  if (
    missing.length > 0 ||
    !form.vehicleClass ||
    miles === null ||
    weight === null ||
    fuelPercent === null ||
    !form.fuelBasis
  ) {
    return { missing };
  }
  return {
    inputs: {
      vehicleClass: form.vehicleClass,
      miles,
      weight,
      vehicleCapacityLb: boxTruck ? null : capacity,
      pickupStart: form.pickupStart,
      deliveryEnd: form.deliveryEnd,
      fuelPercent,
      fuelBasis: form.fuelBasis,
      trip: form.trip,
      extras: form.extras.filter((extra) => extraOffered(extra, boxTruck)),
      dryIcePounds: num(form.dryIcePounds) ?? 0,
      pickupWaitMinutes: num(form.pickupWait) ?? 0,
      deliveryWaitMinutes: num(form.deliveryWait) ?? 0,
      additionalDeliveryAttempts: Math.round(num(form.deliveryAttempts) ?? 0),
      airportRecoveryAttempts: Math.round(num(form.recoveryAttempts) ?? 0),
      helperHours: helperHours ?? 0,
      helperHourlyRate: helperRate,
      accountNo: list?.accountNo ?? null,
      customerExtras,
    },
  };
}

/** The vehicle's cargo capacity: the CSR's own figure saved in this browser, else the standard one. */
function capacityFor(vehicleClass: VehicleClass, saved: SavedDefaults = loadDefaults()): string {
  if (vehicleClass === "box-truck") return String(VEHICLE_CAPACITY_LB["box-truck"]);
  return saved.capacity?.[vehicleClass] || String(VEHICLE_CAPACITY_LB[vehicleClass]);
}

function initialForm(detection: QuoteRequestDetection): Form {
  const f = detection.fields;
  const estimates = detection.estimates;
  const saved = loadDefaults();
  const weight = f.weight ?? estimates.weight;
  const helper = f.needsHelper || f.helperHours !== null;
  const vehicleClass =
    f.vehicleClass ??
    pickVehicle({ weight, pallets: f.pallets, truckItem: estimates.truckItem, extras: f.extras, helper }).vehicleClass;
  // With no time in the email the quote is priced as picked up now, and
  // delivered after the drive plus an hour; the card says so.
  const pickupStart = f.pickupStart ?? toEasternWallClock(new Date());
  // The fuel surcharge the email states; else the one the reading assigned
  // (Xcelerator's current one for the vehicle, or the default); else the
  // built-in default until the card's own lookup answers. A stated % without
  // a basis takes the assigned basis.
  const assigned = fuelChoice(
    vehicleClass,
    detection.fuel?.xcelerator ?? null,
    detection.fuel?.defaults ?? DEFAULT_FUEL_SURCHARGES,
  )!.entry;
  const fuelStated = f.fuelPercent !== null;
  return {
    pickupAddress: f.pickupAddress ?? "",
    deliveryAddress: f.deliveryAddress ?? "",
    vehicleClass,
    miles: f.miles?.toString() ?? "",
    weight: weight?.toString() ?? "",
    capacity: capacityFor(vehicleClass, saved),
    pickupStart,
    deliveryEnd: f.deliveryEnd ?? assumedDeliveryEnd(pickupStart, null),
    fuelPercent: String(fuelStated ? f.fuelPercent : assigned.percent),
    fuelBasis: (fuelStated ? f.fuelBasis : null) ?? assigned.basis,
    trip: f.trip ?? "one-way",
    extras: f.extras,
    dryIcePounds: f.dryIcePounds?.toString() ?? "",
    pickupWait: f.pickupWaitMinutes?.toString() ?? "",
    deliveryWait: f.deliveryWaitMinutes?.toString() ?? "",
    deliveryAttempts: f.additionalDeliveryAttempts?.toString() ?? "",
    recoveryAttempts: f.airportRecoveryAttempts?.toString() ?? "",
    helper,
    helperHours: f.helperHours?.toString() ?? "",
    helperRate: "",
    customerExtras: {},
    vehicleAuto: !f.vehicleClass,
    capacityAuto: true,
    // A surcharge the email states stays put when the vehicle changes.
    fuelAuto: !fuelStated,
    weightAuto: f.weight === null && estimates.weight !== null,
    pickupAuto: !f.pickupStart,
    deliveryAuto: !f.deliveryEnd,
    driveMinutes: null,
  };
}

function durationText(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h && m ? `${h} h ${m} min` : h ? `${h} h` : `${m} min`;
}

const inputClass =
  "w-full rounded-lg border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-900 outline-none transition-shadow focus:border-indigo-500 focus:ring-4 focus:ring-indigo-500/15 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:focus:border-indigo-400";

function Labeled({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{label}</span>
      {children}
      {hint && <span className="text-xs text-zinc-500 dark:text-zinc-400">{hint}</span>}
    </label>
  );
}

function QuoteHeader({ summary }: { summary: string }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Quote request</h2>
        <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-100 px-2.5 py-1 text-xs font-medium text-indigo-700 dark:bg-indigo-900/60 dark:text-indigo-300">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
          This email asks for a price
        </span>
      </div>
      {summary && <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">{summary}</p>}
    </>
  );
}

const cardSectionClass =
  "rounded-2xl border border-indigo-200 bg-white shadow-sm dark:border-indigo-900/70 dark:bg-zinc-900";

/** Stands in for the quote card while the email's attachments are read for its details. */
export function QuoteReadingDocuments({
  summary,
  documents,
  cardClass,
}: {
  summary: string;
  documents: string[];
  cardClass: string;
}) {
  return (
    <section className={`${cardSectionClass} ${cardClass}`} aria-busy="true">
      <QuoteHeader summary={summary} />
      <p className="mt-3 flex items-start gap-2 text-sm text-zinc-600 dark:text-zinc-400">
        <span className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-indigo-200 border-t-indigo-600 dark:border-indigo-900 dark:border-t-indigo-400" />
        <span>
          Reading {documents.length === 1 ? "the attachment" : `${documents.length} attachments`} for the quote
          details: {documents.join(", ")}…
        </span>
      </p>
    </section>
  );
}

/**
 * Shown when the email open in Missive asks for a price quote. The details
 * the email states are filled in; the route miles and drive time come from
 * Google Maps; the fuel surcharge and what it applies to come from
 * Xcelerator's current surcharges for the vehicle; the vehicle, its
 * capacity, the weight and the times the email leaves out are worked out by
 * the sizing rules and the AI's estimate. All of it is listed so the CSR can
 * check it. Quote Engine's rate sheet prices it and the reply with that price
 * is drafted. Nothing is sent: the CSR puts the reply into Missive and sends
 * it there.
 */
export function QuoteRequest({
  detection,
  email,
  missiveHost,
  cardClass,
  showReply = true,
}: {
  detection: QuoteRequestDetection;
  /** The email the quote answers. */
  email: InquiryEmail;
  /** Whether Missive is hosting the page, so the reply can go into a draft there. */
  missiveHost: boolean;
  cardClass: string;
  /** Whether the suggested reply is drafted and shown under the price (off on /quote-agent for now). */
  showReply?: boolean;
}) {
  const fields = detection.fields;
  const estimates = detection.estimates;
  const read = detection.read;
  // Fields taken from an earlier message or a document rather than the open email.
  const fromElsewhere = Object.entries(detection.fieldSources ?? {}).map(
    ([field, source]) => `${QUOTE_FIELD_LABELS[field as QuoteField]} (${source})`,
  );
  const [form, setForm] = useState<Form>(() => initialForm(detection));
  // Priced straight away once the fuel surcharge (and the miles, when they are
  // looked up) have come back and everything is filled in; otherwise the CSR
  // fills the gaps and presses Calculate.
  const [calc, setCalc] = useState<CalcState>({ status: "idle" });
  /** Bumped by "Submit to Xcelerator": the save section scrolls into view and checks the quote. */
  const [submitRequest, setSubmitRequest] = useState(0);
  const [copied, setCopied] = useState(false);
  const [insert, setInsert] = useState<InsertState>({ status: "idle" });
  // Miles are looked up straight away when the email names both places but no distance.
  const [milesLookup, setMilesLookup] = useState<MilesState>(() =>
    form.pickupAddress.trim() && form.deliveryAddress.trim() && !form.miles.trim()
      ? { status: "loading" }
      : { status: "idle" },
  );
  // The reading normally comes with the fuel surcharge looked up; only
  // without it does the card ask Xcelerator itself.
  const [fuel, setFuel] = useState<FuelState>(() =>
    !detection.fuel
      ? { status: "loading" }
      : detection.fuel.xcelerator
        ? { status: "ready", table: detection.fuel.xcelerator }
        : { status: "unavailable", message: detection.fuel.unavailable ?? "Xcelerator has no fuel surcharge to use" },
  );
  // The per-vehicle fallback: the server's (which can be set by env), else built in.
  const [fuelDefaults, setFuelDefaults] = useState<FuelSurchargeDefaults>(
    () => detection.fuel?.defaults ?? DEFAULT_FUEL_SURCHARGES,
  );
  // The customer's account and its own extras list, looked up from the sender on opening.
  const [customer, setCustomer] = useState<CustomerState>({ status: "loading" });
  const customerList = customer.status === "ready" ? customer.list : null;
  /** The account picker is open (to change the account, or because the card asked for one). */
  const [picking, setPicking] = useState(false);
  const [accountQuery, setAccountQuery] = useState("");
  const [accountResults, setAccountResults] = useState<XceleratorAccount[] | null>(null);
  const [accountSearchError, setAccountSearchError] = useState("");
  const customerRowRef = useRef<HTMLDivElement>(null);
  const accountSearchRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);
  const milesSeqRef = useRef(0);
  const customerSeqRef = useRef(0);
  // The form as it is now, for work that finishes after the CSR may have typed more.
  const formRef = useRef(form);
  useEffect(() => {
    formRef.current = form;
  }, [form]);
  // The customer's extras list as it is now, for work that finishes later.
  const listRef = useRef<CustomerExtrasList | null>(null);
  // The lookups the first automatic pricing waits for.
  const autoRef = useRef({ miles: milesLookup.status === "loading", fuel: true, customer: true, done: false });

  function update(patch: Partial<Form>) {
    setForm((prev) => ({ ...prev, ...patch }));
  }

  /** Xcelerator's (else the default) fuel surcharge for the form's vehicle, while the CSR hasn't typed their own. */
  function withFuel(prev: Form, table: XceleratorFuelSurcharges | null, defaults: FuelSurchargeDefaults): Form {
    const choice = prev.fuelAuto ? fuelChoice(prev.vehicleClass, table, defaults) : null;
    return choice ? { ...prev, fuelPercent: String(choice.entry.percent), fuelBasis: choice.entry.basis } : prev;
  }

  /** The form with another vehicle: its capacity follows, and the fuel surcharge unless typed on this card. */
  function withVehicle(prev: Form, vehicleClass: VehicleClass | ""): Form {
    const next: Form = {
      ...prev,
      vehicleClass,
      capacity: vehicleClass ? capacityFor(vehicleClass) : "",
      capacityAuto: true,
    };
    return withFuel(next, fuel.status === "ready" ? fuel.table : null, fuelDefaults);
  }

  function changePlace(patch: Pick<Partial<Form>, "pickupAddress" | "deliveryAddress">) {
    update(patch);
    // Miles fetched for the old places no longer apply; a lookup still running is dropped.
    milesSeqRef.current += 1;
    setMilesLookup({ status: "idle" });
  }

  function sizingLoad(
    weight: number | null,
    extras: QuoteExtra[],
    helper: boolean,
    list: CustomerExtrasList | null,
  ): LoadForSizing {
    // The rate sheet offers a second person with box trucks only; a customer's own list prices one on any vehicle.
    return { weight, pallets: fields.pallets, truckItem: estimates.truckItem, extras, helper: helper && !listExtraFor(list, "helper") };
  }

  /** Prices the quote once every lookup started on opening has answered, if nothing is missing. */
  function settleAuto(which: "miles" | "fuel" | "customer", next: Form) {
    const auto = autoRef.current;
    if (auto.done) return;
    auto[which] = false;
    if (auto.miles || auto.fuel || auto.customer) return;
    auto.done = true;
    if ("inputs" in buildInputs(next, listRef.current)) {
      setCalc({ status: "loading" });
      void runCalculation(next);
    }
  }

  /**
   * Sets the customer, and with a new extras list re-sizes a vehicle the
   * sizing rules picked (a second person on the customer's list doesn't need
   * a box truck the way the rate sheet's does).
   */
  function putCustomer(next: CustomerState) {
    const list = next.status === "ready" ? next.list : null;
    const changed = list !== listRef.current;
    listRef.current = list;
    setCustomer(next);
    if (changed) {
      applyNow((prev) => {
        if (!prev.vehicleAuto) return prev;
        const { vehicleClass } = pickVehicle(sizingLoad(num(prev.weight), prev.extras, prev.helper, list));
        return vehicleClass !== prev.vehicleClass ? withVehicle(prev, vehicleClass) : prev;
      });
    }
  }

  /** The sender's account in Xcelerator and its extras list, looked up once on opening. */
  async function lookUpCustomer(current: Form) {
    const seq = ++customerSeqRef.current;
    const failed = (message: string): CustomerState => ({
      status: "ready",
      account: null,
      candidates: [],
      auto: false,
      list: null,
      listLoading: false,
      message,
    });
    try {
      const res = await fetch("/api/web-agent/quote/customer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderEmail: email.from,
          pickupAddress: current.pickupAddress.trim() || null,
          deliveryAddress: current.deliveryAddress.trim() || null,
        }),
      });
      const data = (await res.json().catch(() => null)) as (Partial<QuoteCustomerLookup> & { error?: string }) | null;
      if (seq !== customerSeqRef.current) return;
      if (res.status === 501) putCustomer({ status: "unavailable" });
      else if (!res.ok || !data) putCustomer(failed(data?.error ?? `Couldn't look up the customer in Xcelerator (${res.status})`));
      else {
        putCustomer({
          status: "ready",
          account: data.account ?? null,
          candidates: data.candidates ?? [],
          auto: Boolean(data.account),
          list: data.list ?? null,
          listLoading: false,
          message: data.reason ?? null,
        });
      }
    } catch {
      if (seq === customerSeqRef.current) putCustomer(failed("Couldn't reach Xcelerator for the customer's account"));
    } finally {
      settleAuto("customer", formRef.current);
    }
  }

  /** Another account for the quote (or none): its extras list is read and the quote re-priced with it. */
  async function chooseAccount(account: XceleratorAccount | null) {
    const seq = ++customerSeqRef.current;
    const candidates = customer.status === "ready" ? customer.candidates : [];
    const base = { status: "ready" as const, account, candidates, auto: false };
    setPicking(false);
    setAccountQuery("");
    setAccountResults(null);
    // Extras picked from the old account's list don't carry over.
    applyNow((prev) => ({ ...prev, customerExtras: {} }));
    putCustomer({ ...base, list: null, listLoading: Boolean(account), message: null });
    if (account) {
      let next: CustomerState;
      try {
        const res = await fetch("/api/web-agent/quote/customer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountNo: account.accountNo }),
        });
        const data = (await res.json().catch(() => null)) as (Partial<QuoteCustomerLookup> & { error?: string }) | null;
        next = res.ok
          ? { ...base, account: data?.account ?? account, list: data?.list ?? null, listLoading: false, message: data?.reason ?? null }
          : { ...base, list: null, listLoading: false, message: data?.error ?? `Couldn't read its extras list (${res.status})` };
      } catch {
        next = { ...base, list: null, listLoading: false, message: "Couldn't reach Xcelerator for its extras list" };
      }
      if (seq !== customerSeqRef.current) return;
      putCustomer(next);
    }
    reprice();
  }

  /** Re-prices with the customer now chosen, once the card has priced (or tried to) and nothing is missing. */
  function reprice() {
    if (!autoRef.current.done) return;
    const next = formRef.current;
    if (!("inputs" in buildInputs(next, listRef.current))) return;
    setCalc({ status: "loading" });
    setInsert({ status: "idle" });
    void runCalculation(next);
  }

  /** Opens the account picker at the top of the card. */
  function openAccountPicker() {
    setPicking(true);
    customerRowRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => accountSearchRef.current?.focus(), 300);
  }

  // Account search as the CSR types.
  useEffect(() => {
    const q = accountQuery.trim();
    if (q.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/web-agent/quote/xcelerator/accounts?q=${encodeURIComponent(q)}`);
        const data = (await res.json().catch(() => null)) as { accounts?: XceleratorAccount[]; error?: string } | null;
        if (cancelled) return;
        setAccountResults(res.ok ? (data?.accounts ?? []) : []);
        setAccountSearchError(res.ok ? "" : (data?.error ?? "The account search failed."));
      } catch {
        if (!cancelled) setAccountSearchError("The account search failed.");
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [accountQuery]);

  /** Applies a change to the form now and to `formRef`, so a lookup answering right after sees it. */
  function applyNow(change: (prev: Form) => Form): Form {
    const next = change(formRef.current);
    formRef.current = next;
    setForm(change);
    return next;
  }

  async function runCalculation(current: Form) {
    const built = buildInputs(current, listRef.current);
    if (!("inputs" in built)) return;
    const seq = ++seqRef.current;
    try {
      const res = await fetch("/api/web-agent/quote/calculate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inputs: built.inputs,
          email,
          draftReply: showReply,
          route: {
            pickupAddress: current.pickupAddress.trim() || null,
            deliveryAddress: current.deliveryAddress.trim() || null,
          },
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | { quote?: QuoteResult; reply?: string; error?: string }
        | null;
      if (seq !== seqRef.current) return;
      if (!res.ok || !data?.quote || typeof data.reply !== "string") {
        setCalc({ status: "error", message: data?.error ?? `Quote error (${res.status})` });
        return;
      }
      saveDefaults(current);
      setCalc({
        status: "ready",
        quote: data.quote,
        reply: data.reply,
        inputs: built.inputs,
        pickupAddress: current.pickupAddress.trim() || null,
        deliveryAddress: current.deliveryAddress.trim() || null,
        seq,
      });
    } catch {
      if (seq === seqRef.current) setCalc({ status: "error", message: "Network error. Try again." });
    }
  }

  /**
   * Fills route miles with Google Maps' driving distance between the pickup and
   * delivery places. `thenCalculate` is for the automatic lookup on opening:
   * the quote is priced once it (and the fuel lookup) answer, when nothing
   * else is missing. The caller shows the lookup as running.
   */
  async function lookUpMiles(current: Form, thenCalculate: boolean) {
    const from = current.pickupAddress.trim();
    const to = current.deliveryAddress.trim();
    if (!from || !to) return;
    const seq = ++milesSeqRef.current;
    try {
      const res = await fetch("/api/web-agent/quote/miles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from, to }),
      });
      const data = (await res.json().catch(() => null)) as
        | { miles?: number; minutes?: number | null; error?: string }
        | null;
      if (seq !== milesSeqRef.current) return;
      if (!res.ok || typeof data?.miles !== "number") {
        setMilesLookup({ status: "error", message: data?.error ?? `Google Maps error (${res.status})` });
        return;
      }
      const miles = String(data.miles);
      const minutes = typeof data.minutes === "number" ? data.minutes : null;
      setMilesLookup({ status: "ready", minutes });
      applyNow((prev) => ({
        ...prev,
        miles,
        driveMinutes: minutes,
        deliveryEnd: prev.deliveryAuto ? assumedDeliveryEnd(prev.pickupStart, minutes) : prev.deliveryEnd,
      }));
    } catch {
      if (seq === milesSeqRef.current) setMilesLookup({ status: "error", message: "Network error. Try again." });
    } finally {
      // With or without new miles, pricing on opening goes ahead if nothing is missing.
      if (thenCalculate) settleAuto("miles", formRef.current);
    }
  }

  /**
   * Fills the fuel surcharge % and what it applies to with Xcelerator's
   * current surcharge for the vehicle, unless the CSR has typed their own.
   * Without one, the default for the vehicle (from the server) is used.
   */
  async function lookUpFuel(current: Form) {
    let table: XceleratorFuelSurcharges | null = null;
    let defaults = fuelDefaults;
    try {
      const res = await fetch("/api/web-agent/quote/fuel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          senderEmail: email.from,
          pickupAddress: current.pickupAddress.trim() || null,
          deliveryAddress: current.deliveryAddress.trim() || null,
          day: current.deliveryEnd.slice(0, 10),
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | { fuel?: XceleratorFuelSurcharges | null; defaults?: unknown; reason?: string; error?: string }
        | null;
      if (isFuelDefaults(data?.defaults)) {
        defaults = data.defaults;
        setFuelDefaults(defaults);
      }
      table = res.ok ? (data?.fuel ?? null) : null;
      setFuel(
        table
          ? { status: "ready", table }
          : {
              status: "unavailable",
              message: res.ok
                ? (data?.reason ?? "Xcelerator has no fuel surcharge to use")
                : (data?.error ?? `Couldn't read the fuel surcharge from Xcelerator (${res.status})`),
            },
      );
    } catch {
      setFuel({ status: "unavailable", message: "Couldn't reach Xcelerator for the fuel surcharge" });
    }
    const next = applyNow((prev) => withFuel(prev, table, defaults));
    settleAuto("fuel", next);
  }

  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (autoStartedRef.current) return;
    autoStartedRef.current = true;
    // With the fuel surcharge already assigned, pricing waits only for the miles (if any).
    // The lookups only set state once their fetch answers, never synchronously here.
    if (detection.fuel) void Promise.resolve().then(() => settleAuto("fuel", formRef.current));
    // eslint-disable-next-line react-hooks/set-state-in-effect
    else void lookUpFuel(form);
    if (milesLookup.status === "loading") void lookUpMiles(form, true);
    void lookUpCustomer(form);
    // Runs once for the email this card was opened for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function toggleHelper(helper: boolean) {
    setForm((prev) => {
      const next: Form = { ...prev, helper };
      // A vehicle the sizing rules picked follows: on the rate sheet a second person needs a box truck.
      if (!prev.vehicleAuto) return next;
      const { vehicleClass } = pickVehicle(sizingLoad(num(prev.weight), prev.extras, helper, customerList));
      return vehicleClass !== prev.vehicleClass ? withVehicle(next, vehicleClass) : next;
    });
  }

  /** How many of an extra from the customer's list ("" for none). */
  function setCustomerExtra(id: number, value: string) {
    setForm((prev) => ({ ...prev, customerExtras: { ...prev.customerExtras, [id]: value } }));
  }

  function changeVehicle(vehicleClass: VehicleClass | "") {
    setForm((prev) => withVehicle({ ...prev, vehicleAuto: false }, vehicleClass));
  }

  function changeWeight(weight: string) {
    setForm((prev) => {
      const next: Form = { ...prev, weight, weightAuto: false };
      // A vehicle the sizing rules picked is re-sized for the new weight.
      if (!prev.vehicleAuto) return next;
      const { vehicleClass } = pickVehicle(sizingLoad(num(weight), prev.extras, prev.helper, customerList));
      return vehicleClass !== prev.vehicleClass ? withVehicle(next, vehicleClass) : next;
    });
  }

  function changePickupStart(pickupStart: string) {
    setForm((prev) => ({
      ...prev,
      pickupStart,
      pickupAuto: false,
      deliveryEnd: prev.deliveryAuto ? assumedDeliveryEnd(pickupStart, prev.driveMinutes) : prev.deliveryEnd,
    }));
  }

  function toggleExtra(extra: QuoteExtra) {
    setForm((prev) => ({
      ...prev,
      extras: prev.extras.includes(extra) ? prev.extras.filter((e) => e !== extra) : [...prev.extras, extra],
    }));
  }

  async function handleCopy(value: string) {
    let ok = false;
    try {
      await navigator.clipboard.writeText(value);
      ok = true;
    } catch {
      // Inside an iframe the Clipboard API is often blocked; use the older copy command.
      try {
        const area = document.createElement("textarea");
        area.value = value;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        ok = document.execCommand("copy");
        area.remove();
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }

  async function handleInsert(value: string) {
    setInsert({ status: "inserting" });
    try {
      await insertIntoMissiveReply(value);
      setInsert({ status: "inserted" });
    } catch (error) {
      const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
      setInsert({ status: "error", message: (message || "Missive did not open the reply").replace(/\.+$/, "") });
    }
  }

  const built = buildInputs(form, customerList);
  const missing = "missing" in built ? built.missing : [];
  const boxTruck = form.vehicleClass === "box-truck";
  // The customer's own prices for the rate-sheet items it lists, and the rest of its list.
  const listAccount = customerList?.accountNo ?? "";
  const listHelper = listExtraFor(customerList, "helper");
  const listRecovery = listExtraFor(customerList, "airportRecovery");
  const listAttempt = listExtraFor(customerList, "deliveryAttempt");
  const otherListExtras = customerList?.extras.filter((e) => !e.sheetItem) ?? [];
  const customerAccount = customer.status === "ready" ? customer.account : null;
  const customerNote =
    customer.status !== "ready"
      ? null
      : customer.listLoading
        ? `Reading ${customer.account?.accountNo}'s extras list from Xcelerator…`
        : customer.list
          ? `Extras are priced from its own Xcelerator list (${customer.list.extras.length} extras); anything not on it uses the ATL rate sheet.`
          : customer.account
            ? `${customer.message ?? "Its extras list couldn't be read"}, so extras use the ATL rate sheet.`
            : `${customer.message ? `${customer.message.replace(/\.+$/, "")}. ` : ""}${
                customer.candidates.length > 0 ? "Pick the customer's account" : "No account matched the sender; search for it"
              } to price extras from its own Xcelerator list. Until then they use the ATL rate sheet.`;
  const pickerOpen = customer.status === "ready" && (picking || !customer.account);
  const accountChoices = accountQuery.trim().length >= 2 && accountResults ? accountResults : customer.status === "ready" ? customer.candidates : [];
  const notInEmail = [
    !fields.pickupAddress && "pickup place",
    !fields.deliveryAddress && "delivery place",
    !fields.miles && !(fields.pickupAddress && fields.deliveryAddress) && "route miles",
    !fields.weight && estimates.weight === null && "weight",
  ].filter((v): v is string => Boolean(v));

  // What was worked out rather than read from the email, while it still stands.
  const weightNow = num(form.weight);
  const capacityNow = num(form.capacity);
  const overCapacity = !boxTruck && weightNow !== null && capacityNow !== null && weightNow > capacityNow;
  const sized = pickVehicle(sizingLoad(weightNow, form.extras, form.helper, customerList));
  const freeWait = boxTruck ? 60 : 15;
  const vehicleWhy = sized.vehicleClass === form.vehicleClass ? sized.reason : "by the sizing rules";
  const deliveryMinutes = Math.max(120, (form.driveMinutes ?? 0) + 60);
  const vehicleName = form.vehicleClass ? VEHICLE_LABELS[form.vehicleClass].toLowerCase() : "";
  // The surcharge the card would use for this vehicle (Xcelerator's, else the
  // default), and whether the fields still hold it.
  const fuelSuggested = fuelChoice(form.vehicleClass, fuel.status === "ready" ? fuel.table : null, fuelDefaults);
  const fuelInUse =
    fuelSuggested &&
    form.fuelPercent.trim() !== "" &&
    Number(form.fuelPercent) === fuelSuggested.entry.percent &&
    form.fuelBasis === fuelSuggested.entry.basis
      ? fuelSuggested
      : null;
  // A surcharge the email (or its thread or documents) states wins while the field still holds it.
  const fuelStatedIn = detection.fieldSources?.fuelPercent ?? "the email";
  const fuelFromEmail =
    fields.fuelPercent !== null && form.fuelPercent.trim() !== "" && Number(form.fuelPercent) === fields.fuelPercent;
  const basisFromEmail = fuelFromEmail && fields.fuelBasis !== null && form.fuelBasis === fields.fuelBasis;
  const fuelFromXcelerator = !fuelFromEmail && fuelInUse?.fromXcelerator ? fuelInUse.entry : null;
  const fuelFromDefault = !fuelFromEmail && fuelInUse && !fuelInUse.fromXcelerator ? fuelInUse.entry : null;
  // Why the default is used rather than Xcelerator's.
  const fuelDefaultWhy =
    fuel.status === "loading"
      ? "until Xcelerator's current one comes back"
      : fuel.status === "unavailable"
        ? fuel.message.replace(/\.+$/, "")
        : `Xcelerator has none for a ${vehicleName}`;
  const basisText = (basis: FuelBasis) => (basis === "transport" ? "the transport charge" : "all charges");
  const capacityText =
    form.capacityAuto && form.vehicleClass
      ? boxTruck
        ? "Capacity: 9,000 lb, fixed by the rate sheet for a box truck"
        : form.capacity === String(VEHICLE_CAPACITY_LB[form.vehicleClass])
          ? `Capacity: ${VEHICLE_CAPACITY_LB[form.vehicleClass].toLocaleString("en-US")} lb, standard for a ${vehicleName}`
          : capacityNow !== null && `Capacity: ${capacityNow.toLocaleString("en-US")} lb, the figure saved in this browser for a ${vehicleName}`
      : null;
  const workedOut = [
    customer.status === "ready" &&
      customer.auto &&
      customer.account &&
      customer.list &&
      `Customer: ${accountLabel(customer.account)}, matched from the sender's email address; extras use its own Xcelerator prices`,
    form.vehicleAuto && form.vehicleClass && `Vehicle: ${VEHICLE_LABELS[form.vehicleClass]} (${vehicleWhy})`,
    form.weightAuto &&
      `Weight: about ${Number(form.weight).toLocaleString("en-US")} lb${estimates.weightReason ? ` (${estimates.weightReason})` : ""}`,
    capacityText,
    fuelFromEmail &&
      form.fuelBasis &&
      `Fuel surcharge: ${fields.fuelPercent}%${fields.fuelPercent === 0 ? " (waived)" : ""}, stated in ${fuelStatedIn}, on ${basisText(form.fuelBasis)}${basisFromEmail ? "" : " (as Xcelerator applies it)"}`,
    fuelFromXcelerator &&
      `Fuel surcharge: ${fuelFromXcelerator.percent}% of ${basisText(fuelFromXcelerator.basis)}, Xcelerator's current "${fuelFromXcelerator.name}" for a ${vehicleName}`,
    fuelFromDefault &&
      fuel.status !== "loading" &&
      `Fuel surcharge: ${fuelFromDefault.percent}% of ${basisText(fuelFromDefault.basis)}, the default "${fuelFromDefault.name}" for a ${vehicleName} (${fuelDefaultWhy}); check it's still current`,
    form.pickupAuto && "Pickup: now (no upcoming pickup time in the email)",
    form.deliveryAuto &&
      `Delivery by: ${durationText(deliveryMinutes)} after pickup (${form.driveMinutes !== null ? `the ${durationText(form.driveMinutes)} drive plus an hour` : "at least two hours"})`,
  ].filter((v): v is string => Boolean(v));
  const fuelHint = fuelFromEmail
    ? `Stated in ${fuelStatedIn}`
    : fuel.status === "loading"
      ? "Getting the current one from Xcelerator…"
      : fuelFromXcelerator
        ? `From Xcelerator ("${fuelFromXcelerator.name}")`
        : fuelFromDefault
          ? `Default for a ${vehicleName}: ${fuelDefaultWhy}`
          : // Typed on this card; the link below the field offers the suggested one back.
            fuel.status === "unavailable"
            ? fuel.message
            : undefined;
  const placesSet = Boolean(form.pickupAddress.trim() && form.deliveryAddress.trim());
  const directionsUrl = placesSet
    ? `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(routeAddress(form.pickupAddress))}&destination=${encodeURIComponent(routeAddress(form.deliveryAddress))}`
    : null;

  return (
    <section id="quote-request" className={`${cardSectionClass} ${cardClass}`}>
      <QuoteHeader summary={detection.summary} />

      {read && (read.threadMessages > 0 || read.documents.length > 0) && (
        <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
          Read from: this email
          {read.threadMessages > 0 &&
            `, ${read.threadMessages} earlier message${read.threadMessages === 1 ? "" : "s"} in the thread`}
          {read.documents.length > 0 && `, ${read.documents.join(", ")}`}.
        </p>
      )}
      {fromElsewhere.length > 0 && (
        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
          Taken from the thread and attachments: {fromElsewhere.join(" · ")}.
        </p>
      )}
      {read && read.skipped.length > 0 && (
        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
          Not read: {read.skipped.map((s) => `${s.name} (${s.why})`).join("; ")}.
        </p>
      )}
      {read?.documentsUnavailable && (
        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">{read.documentsUnavailable}</p>
      )}

      {(fields.pieces || fields.pallets) && (
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
          {[fields.pieces && `Pieces: ${fields.pieces}`, fields.pallets && `Pallets: ${fields.pallets}`]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}

      {detection.unreadReason && (
        <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-300">
          {detection.unreadReason}
        </p>
      )}

      {!detection.unreadReason && notInEmail.length > 0 && (
        <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
          Not in the email{read?.documents.length ? " or its attachments" : ""}: {notInEmail.join(", ")}.
        </p>
      )}

      {workedOut.length > 0 && (
        <div className="mt-3 rounded-xl border border-indigo-100 bg-indigo-50/60 px-3 py-2 text-xs text-indigo-900 dark:border-indigo-900/60 dark:bg-indigo-950/40 dark:text-indigo-200">
          <p className="font-medium">Worked out for you (check before you send it):</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">
            {workedOut.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (missing.length > 0) return;
          setCalc({ status: "loading" });
          setInsert({ status: "idle" });
          void runCalculation(form);
        }}
        className="mt-4 flex flex-col gap-4"
      >
        {customer.status === "unavailable" && (
          // Said once, so a card without the customer's extras isn't mistaken for missing them.
          <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-300">
            Customer extras aren&apos;t available here: Xcelerator&apos;s back-office login isn&apos;t set up on this
            server, so every extra uses the ATL rate sheet.
          </p>
        )}
        {customer.status !== "unavailable" && (
          <div
            ref={customerRowRef}
            className="flex flex-col gap-1.5 rounded-xl border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-800"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">Customer</span>
              {customer.status === "loading" ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-indigo-200 border-t-indigo-600 dark:border-indigo-900 dark:border-t-indigo-400" />
                  Looking up the sender&apos;s account in Xcelerator…
                </span>
              ) : customerAccount ? (
                <>
                  <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">
                    {accountLabel(customerAccount)}
                  </span>
                  {!picking && (
                    <button
                      type="button"
                      onClick={openAccountPicker}
                      className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                    >
                      Change
                    </button>
                  )}
                </>
              ) : (
                <span className="text-xs text-zinc-500 dark:text-zinc-400">No account chosen</span>
              )}
            </div>
            {customerNote && <span className="text-xs text-zinc-500 dark:text-zinc-400">{customerNote}</span>}
            {pickerOpen && (
              <div className="flex flex-col gap-1.5">
                <input
                  ref={accountSearchRef}
                  type="search"
                  value={accountQuery}
                  onChange={(e) => setAccountQuery(e.target.value)}
                  onKeyDown={(e) => {
                    // Enter here searches; it must not submit the quote form.
                    if (e.key === "Enter") e.preventDefault();
                  }}
                  placeholder="Search an account by name or number"
                  className={inputClass}
                />
                {accountSearchError && <span className="text-xs text-red-600 dark:text-red-400">{accountSearchError}</span>}
                <div className="flex flex-wrap items-center gap-1.5">
                  {accountChoices.map((a) => (
                    <button
                      key={a.clientId}
                      type="button"
                      onClick={() => void chooseAccount(a)}
                      className="rounded-full border border-zinc-300 px-2.5 py-0.5 text-xs text-zinc-700 hover:border-indigo-400 hover:text-indigo-700 dark:border-zinc-700 dark:text-zinc-300 dark:hover:text-indigo-300"
                    >
                      {accountLabel(a)}
                    </button>
                  ))}
                  {accountQuery.trim().length >= 2 && accountResults?.length === 0 && (
                    <span className="text-xs text-zinc-500 dark:text-zinc-400">No account starts with that.</span>
                  )}
                  {customerAccount && (
                    <>
                      <button
                        type="button"
                        onClick={() => void chooseAccount(null)}
                        className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                      >
                        No account (rate sheet prices)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setPicking(false);
                          setAccountQuery("");
                          setAccountResults(null);
                        }}
                        className="text-xs font-medium text-zinc-500 hover:underline dark:text-zinc-400"
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <Labeled label="Pickup from">
            <input
              type="text"
              value={form.pickupAddress}
              onChange={(e) => changePlace({ pickupAddress: e.target.value })}
              placeholder="Business name or address"
              className={inputClass}
            />
          </Labeled>
          <Labeled label="Deliver to">
            <input
              type="text"
              value={form.deliveryAddress}
              onChange={(e) => changePlace({ deliveryAddress: e.target.value })}
              placeholder="Business name or address"
              className={inputClass}
            />
          </Labeled>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Labeled label="Vehicle" hint={form.vehicleClass ? VEHICLE_SHEET_NOTES[form.vehicleClass] : undefined}>
            <select
              value={form.vehicleClass}
              onChange={(e) => changeVehicle(e.target.value as VehicleClass | "")}
              className={inputClass}
            >
              <option value="">Choose…</option>
              {VEHICLE_CLASSES.map((v) => (
                <option key={v} value={v}>
                  {VEHICLE_LABELS[v]}
                </option>
              ))}
            </select>
          </Labeled>
          <Labeled label="Route miles">
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={form.miles}
              onChange={(e) => update({ miles: e.target.value })}
              className={inputClass}
            />
            <button
              type="button"
              onClick={() => {
                setMilesLookup({ status: "loading" });
                void lookUpMiles(form, false);
              }}
              disabled={!placesSet || milesLookup.status === "loading"}
              title={placesSet ? "Driving miles between the two places, from Google Maps" : "Enter the pickup and delivery places first"}
              className="self-start text-xs font-medium text-indigo-600 hover:underline disabled:cursor-not-allowed disabled:text-zinc-400 disabled:no-underline dark:text-indigo-400 dark:disabled:text-zinc-500"
            >
              {milesLookup.status === "loading" ? "Getting miles from Google Maps…" : "Get miles from Google Maps"}
            </button>
            {milesLookup.status === "ready" && (
              <span className="text-xs text-emerald-700 dark:text-emerald-400">
                From Google Maps{milesLookup.minutes !== null && ` · about ${milesLookup.minutes} min drive`}
              </span>
            )}
            {milesLookup.status === "error" && (
              <span className="text-xs text-red-600 dark:text-red-400">{milesLookup.message}</span>
            )}
            {directionsUrl && (
              <a
                href={directionsUrl}
                onClick={openLinkInNewTab}
                rel="noopener noreferrer"
                className="text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                Check the route in Google Maps
              </a>
            )}
          </Labeled>
          <Labeled label="Weight (lb)">
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={form.weight}
              onChange={(e) => changeWeight(e.target.value)}
              className={inputClass}
            />
          </Labeled>
          <Labeled
            label="Vehicle capacity (lb)"
            hint={
              boxTruck
                ? "Box truck: fixed at 9,000 lb"
                : overCapacity
                  ? "The weight is over this capacity: pick a bigger vehicle"
                  : undefined
            }
          >
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="1"
              disabled={boxTruck}
              value={boxTruck ? "9000" : form.capacity}
              onChange={(e) => update({ capacity: e.target.value, capacityAuto: false })}
              aria-invalid={overCapacity}
              className={`${inputClass} disabled:opacity-60`}
            />
          </Labeled>
          <Labeled label="Pickup start (Atlanta)">
            <input
              type="datetime-local"
              value={form.pickupStart}
              onChange={(e) => changePickupStart(e.target.value)}
              className={inputClass}
            />
          </Labeled>
          <Labeled label="Delivery by (Atlanta)">
            <input
              type="datetime-local"
              value={form.deliveryEnd}
              onChange={(e) => update({ deliveryEnd: e.target.value, deliveryAuto: false })}
              className={inputClass}
            />
          </Labeled>
          <Labeled label="Fuel surcharge %" hint={fuelHint}>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={form.fuelPercent}
              onChange={(e) => update({ fuelPercent: e.target.value, fuelAuto: false })}
              placeholder={fuel.status === "loading" ? "From Xcelerator…" : undefined}
              className={inputClass}
            />
            {fuelSuggested && !fuelInUse && (
              <button
                type="button"
                onClick={() =>
                  update({
                    fuelPercent: String(fuelSuggested.entry.percent),
                    fuelBasis: fuelSuggested.entry.basis,
                    fuelAuto: true,
                  })
                }
                className="self-start text-left text-xs font-medium text-indigo-600 hover:underline dark:text-indigo-400"
              >
                {fuelSuggested.fromXcelerator ? "Use Xcelerator's current" : "Use the default"}{" "}
                {fuelSuggested.entry.percent}% of {basisText(fuelSuggested.entry.basis)} (&quot;
                {fuelSuggested.entry.name}&quot;)
              </button>
            )}
          </Labeled>
          <Labeled
            label="Fuel surcharge on"
            hint={
              basisFromEmail
                ? `Stated in ${fuelStatedIn}`
                : fuelFromXcelerator || (fuelFromEmail && fuel.status === "ready")
                  ? "As Xcelerator applies it"
                  : fuelFromDefault || fuelFromEmail
                    ? "As Xcelerator applies it (default)"
                    : undefined
            }
          >
            <select
              value={form.fuelBasis}
              onChange={(e) => update({ fuelBasis: e.target.value as FuelBasis | "", fuelAuto: false })}
              className={inputClass}
            >
              <option value="">Choose…</option>
              <option value="transport">Transport charges only</option>
              <option value="subtotal">All charges</option>
            </select>
          </Labeled>
          <Labeled label="Trip">
            <select value={form.trip} onChange={(e) => update({ trip: e.target.value as Trip })} className={inputClass}>
              {TRIPS.map((t) => (
                <option key={t} value={t}>
                  {TRIP_LABELS[t]}
                </option>
              ))}
            </select>
          </Labeled>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {QUOTE_EXTRAS.filter((extra) => extraOffered(extra, boxTruck)).map((extra) => {
            // With the customer's list, the extra goes by its name there ("Dry Ice PU", "2nd Counter").
            const own = listExtraFor(customerList, extra);
            return (
              <label
                key={extra}
                title={own ? `${QUOTE_EXTRA_LABELS[extra]} on the rate sheet; "${own.name}" on ${listAccount}'s list in Xcelerator` : undefined}
                className="inline-flex items-center gap-1.5 text-sm text-zinc-700 dark:text-zinc-300"
              >
                <input
                  type="checkbox"
                  checked={form.extras.includes(extra)}
                  onChange={() => toggleExtra(extra)}
                  className="h-4 w-4 rounded border-zinc-300 text-indigo-600 dark:border-zinc-700"
                />
                {own ? own.name : QUOTE_EXTRA_LABELS[extra]}
                {own && <span className="text-xs text-indigo-700 dark:text-indigo-300">{customerExtraPrice(own)}</span>}
              </label>
            );
          })}
          <label className="inline-flex items-center gap-1.5 text-sm text-zinc-700 dark:text-zinc-300">
            Dry ice (lb)
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step="0.01"
              value={form.dryIcePounds}
              onChange={(e) => update({ dryIcePounds: e.target.value })}
              className={`${inputClass} w-20`}
            />
          </label>
          <label className="inline-flex items-center gap-1.5 text-sm text-zinc-700 dark:text-zinc-300">
            <input
              type="checkbox"
              checked={form.helper}
              onChange={(e) => toggleHelper(e.target.checked)}
              className="h-4 w-4 rounded border-zinc-300 text-indigo-600 dark:border-zinc-700"
            />
            {listHelper ? `Second person (${listHelper.name})` : "Second person (helper)"}
            {listHelper && (
              <span className="text-xs text-indigo-700 dark:text-indigo-300" title={`"${listHelper.name}" on ${listAccount}'s extras list`}>
                {customerExtraPrice(listHelper)}
              </span>
            )}
          </label>
        </div>

        {otherListExtras.length > 0 && (
          <div className="rounded-xl border border-zinc-200 px-3 py-2 dark:border-zinc-800">
            <p className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              More extras on {listAccount}&apos;s list
            </p>
            <div className="mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-2">
              {otherListExtras.map((extra) =>
                extra.type === "unit" ? (
                  <label key={extra.id} className="flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300">
                    <input
                      type="number"
                      inputMode="decimal"
                      min="0"
                      step="1"
                      value={form.customerExtras[extra.id] ?? ""}
                      onChange={(e) => setCustomerExtra(extra.id, e.target.value)}
                      placeholder="0"
                      aria-label={`${extra.name}, how many`}
                      className={`${inputClass} w-16`}
                    />
                    <span>
                      {extra.name}{" "}
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">{customerExtraPrice(extra)}</span>
                    </span>
                  </label>
                ) : (
                  <label key={extra.id} className="flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      checked={Boolean(num(form.customerExtras[extra.id] ?? ""))}
                      onChange={(e) => setCustomerExtra(extra.id, e.target.checked ? "1" : "")}
                      className="h-4 w-4 rounded border-zinc-300 text-indigo-600 dark:border-zinc-700"
                    />
                    <span>
                      {extra.name}{" "}
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">{customerExtraPrice(extra)}</span>
                    </span>
                  </label>
                ),
              )}
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Labeled label="Wait at pickup (min)" hint={`${freeWait} min free`}>
            <input
              type="number"
              inputMode="numeric"
              min="0"
              step="1"
              value={form.pickupWait}
              onChange={(e) => update({ pickupWait: e.target.value })}
              placeholder="0"
              className={inputClass}
            />
          </Labeled>
          <Labeled label="Wait at delivery (min)" hint={`${freeWait} min free`}>
            <input
              type="number"
              inputMode="numeric"
              min="0"
              step="1"
              value={form.deliveryWait}
              onChange={(e) => update({ deliveryWait: e.target.value })}
              placeholder="0"
              className={inputClass}
            />
          </Labeled>
          <Labeled
            label="Extra delivery attempts"
            hint={
              listAttempt
                ? `Each one is ${listAttempt.amount}% of the base (${listAttempt.name})`
                : "Each one is the base price again"
            }
          >
            <input
              type="number"
              inputMode="numeric"
              min="0"
              step="1"
              value={form.deliveryAttempts}
              onChange={(e) => update({ deliveryAttempts: e.target.value })}
              placeholder="0"
              className={inputClass}
            />
          </Labeled>
          <Labeled
            label="Airport recovery attempts"
            hint={listRecovery ? `${customerExtraPrice(listRecovery)} each (${listRecovery.name})` : "$18.00 each"}
          >
            <input
              type="number"
              inputMode="numeric"
              min="0"
              step="1"
              value={form.recoveryAttempts}
              onChange={(e) => update({ recoveryAttempts: e.target.value })}
              placeholder="0"
              className={inputClass}
            />
          </Labeled>
          {form.helper && (
            <>
              <Labeled
                label="Helper hours"
                hint={listHelper ? `${listHelper.name}: ${customerExtraPrice(listHelper)} (${listAccount}'s list)` : undefined}
              >
                <input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  step="0.25"
                  value={form.helperHours}
                  onChange={(e) => update({ helperHours: e.target.value })}
                  className={inputClass}
                />
              </Labeled>
              {!listHelper && (
                <Labeled label="Helper $ per hour" hint="Priced by quote only on the sheet">
                  <input
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="0.01"
                    value={form.helperRate}
                    onChange={(e) => update({ helperRate: e.target.value })}
                    className={inputClass}
                  />
                </Labeled>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={missing.length > 0 || calc.status === "loading"}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-400"
          >
            {calc.status === "loading" ? (
              <>
                <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                Calculating…
              </>
            ) : calc.status === "ready" ? (
              "Recalculate"
            ) : (
              "Calculate quote"
            )}
          </button>
          {calc.status === "ready" && (
            <button
              type="button"
              onClick={() => setSubmitRequest((n) => n + 1)}
              title="Checks the priced quote with Xcelerator and shows what it will store. Nothing is saved until you confirm."
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-indigo-300 px-4 py-2 text-sm font-medium text-indigo-700 transition-colors hover:bg-indigo-50 dark:border-indigo-800 dark:text-indigo-300 dark:hover:bg-indigo-950"
            >
              Submit to Xcelerator
            </button>
          )}
          {(fuel.status === "loading" || customer.status === "loading") && calc.status === "idle" ? (
            <span className="text-xs text-zinc-500 dark:text-zinc-400">
              {fuel.status === "loading"
                ? "Getting the fuel surcharge from Xcelerator…"
                : "Looking up the customer's account and its extras in Xcelerator…"}
            </span>
          ) : (
            missing.length > 0 && (
              <span className="text-xs text-zinc-500 dark:text-zinc-400">Still needed: {missing.join(", ")}.</span>
            )
          )}
        </div>
      </form>

      {calc.status === "error" && (
        <p className="mt-4 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950 dark:text-red-300">
          {calc.message}
        </p>
      )}

      {calc.status === "ready" && (
        <div className="mt-5 border-t border-zinc-100 pt-4 dark:border-zinc-800">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">Quoted total</span>
            <span className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
              {formatCents(calc.quote.totalCents, calc.quote.currency)}
            </span>
          </div>
          <ul className="mt-2 divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
            {calc.quote.charges.map((charge, i) => (
              <li key={`${i}-${charge.description}`} className="flex items-start justify-between gap-3 py-1.5">
                <span className="text-zinc-600 dark:text-zinc-400">
                  {charge.description}
                  {charge.quantity !== 1 && ` × ${charge.quantity}`}
                </span>
                <span className="shrink-0 text-zinc-800 dark:text-zinc-200">
                  {formatCents(charge.quantity * charge.rateCents, calc.quote.currency)}
                </span>
              </li>
            ))}
          </ul>
          {(calc.quote.baseRate || calc.quote.priceList) && (
            <p className="mt-2 text-xs text-indigo-700 dark:text-indigo-300">
              {calc.quote.baseRate &&
                `Base rate from ${calc.quote.baseRate.accountNo}'s "${calc.quote.baseRate.scheme}" pricing in Xcelerator. `}
              {calc.quote.priceList && `Extras priced from ${accountLabel(calc.quote.priceList)}'s own extras list in Xcelerator.`}
            </p>
          )}
          {calc.quote.warnings.map((warning) => (
            <p
              key={warning}
              className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-300"
            >
              {warning}
            </p>
          ))}

          <XceleratorQuoteSave
            key={calc.seq}
            inputs={calc.inputs}
            pickupAddress={calc.pickupAddress}
            deliveryAddress={calc.deliveryAddress}
            pieces={fields.pieces}
            pallets={fields.pallets}
            callerName={email.fromName || email.from}
            account={customerAccount}
            accountPending={customer.status === "loading" || (customer.status === "ready" && customer.listLoading)}
            unavailable={customer.status === "unavailable"}
            onPickAccount={openAccountPicker}
            submitRequest={submitRequest}
          />

          {showReply && (
            <>
              <div className="mb-3 mt-5 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Suggested reply with the quote</h3>
                <div className="flex items-center gap-2">
                  {missiveHost && (
                    <button
                      type="button"
                      onClick={() => void handleInsert(calc.reply)}
                      disabled={insert.status === "inserting"}
                      title="Opens a reply to this email in Missive with this text in it. Nothing is sent."
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white shadow-sm transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-400"
                    >
                      {insert.status === "inserting" ? "Inserting…" : "Insert into reply"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleCopy(calc.reply)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 px-2.5 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  >
                    {copied ? "Copied!" : "Copy"}
                  </button>
                </div>
              </div>
              <textarea
                readOnly
                value={calc.reply}
                rows={10}
                className="w-full resize-none rounded-xl border border-zinc-200 bg-zinc-50 p-3.5 font-mono text-xs leading-relaxed text-zinc-800 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-200"
              />
              {insert.status === "inserted" && (
                <p className="mt-2 text-xs text-emerald-700 dark:text-emerald-400">
                  Put into a reply in Missive. Nothing was sent: review it there and send it.
                </p>
              )}
              {insert.status === "error" && (
                <p className="mt-2 text-xs text-red-600 dark:text-red-400">
                  Couldn&apos;t put the reply into Missive ({insert.message}). Use Copy instead.
                </p>
              )}
            </>
          )}

        </div>
      )}
    </section>
  );
}
