// Ready-made email replies for the answers on the /web-agent order card:
// has the driver arrived at pickup, has the order been delivered, POD
// information, final charges and the charge breakdown. Each comes as email
// HTML (bold labels, one fact per line) plus a plain-text copy, built only
// from the order as Xcelerator gave it. Nothing here sends anything: the page
// puts the HTML into a reply draft (or the clipboard) for the CSR to check.
//
// Asked for by Brett 2026-12-01, in place of the AI-suggested reply: "lets
// just put together templates for these ... a 'click to Reply All' response
// for each answer", formatted as HTML "so the response looks good".

import type { ChargeLine } from "@/lib/charge-breakdown";
import type { OrderInquiry } from "@/lib/xcelerator";

export type ReplyTopic = "pickup" | "delivery" | "pod" | "charges" | "breakdown";

/** How each answer is named in the page's buttons and notes. */
export const REPLY_TOPIC_LABEL: Record<ReplyTopic, string> = {
  pickup: "pickup",
  delivery: "delivery",
  pod: "POD",
  charges: "final charges",
  breakdown: "charge breakdown",
};

export type ReplyTemplate = { html: string; text: string };

type Inline = string | { strong: string };
type Row = { label: string; value: string; strong?: boolean };
type Block = { kind: "p"; parts: Inline[] } | { kind: "rows"; rows: Row[] };

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A date for a customer email, e.g. "11/20/2026, 9:15 AM"; null when there is none. */
function emailDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("en-US", {
    month: "2-digit",
    day: "2-digit",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function place(company: string | null, location: string): string | null {
  return [company, location].map((part) => part?.trim()).filter(Boolean).join(", ") || null;
}

/** Rows whose value is missing are left out. */
function rows(...candidates: [label: string, value: string | null | undefined, strong?: boolean][]): Block {
  return {
    kind: "rows",
    rows: candidates
      .filter((c): c is [string, string, boolean | undefined] => Boolean(c[1]))
      .map(([label, value, strong]) => ({ label, value, strong })),
  };
}

const p = (...parts: Inline[]): Block => ({ kind: "p", parts });

/**
 * The first name to greet the sender by: "Jane" for "Jane Doe", none for
 * names that don't look like a person's ("DHL Ops", "Receiving", "Doe, Jane",
 * an address), which get a plain "Hello,".
 */
export function firstNameForGreeting(name: string | null | undefined): string | null {
  const words = (name ?? "").trim().split(/\s+/);
  if (words.length < 2 || words.length > 4) return null;
  return /^\p{Lu}\p{Ll}+(?:[-'’]\p{L}+)?$/u.test(words[0]) ? words[0] : null;
}

/** A detail from the charge breakdown worth showing a customer ("1 × $25.00", "6%"); internal notes are dropped. */
function customerDetail(detail: string | null | undefined): string | null {
  if (!detail || /itemized|total|read|flat/i.test(detail)) return null;
  return detail.replace(/ rate$/, "");
}

function pickupBlocks(order: OrderInquiry, ref: Inline): Block[] {
  const stop = order.pickup;
  const where = place(stop.company, stop.location);
  if (stop.departedAt || (stop.arrived && order.delivery.delivered)) {
    return [
      p("Order ", ref, " has been picked up."),
      rows(["Picked up from", where], ["Driver arrived", emailDate(stop.arrivedAt)], ["Driver departed", emailDate(stop.departedAt)]),
    ];
  }
  if (stop.arrived) {
    return [
      p("Our driver has arrived at pickup for order ", ref, "."),
      rows(["Pickup location", where], ["Driver arrived", emailDate(stop.arrivedAt)]),
    ];
  }
  return [
    p("Our driver has not arrived at pickup for order ", ref, " yet."),
    rows(["Pickup location", where], ["Scheduled pickup", emailDate(stop.scheduledAt)]),
  ];
}

function deliveryBlocks(order: OrderInquiry, ref: Inline): Block[] {
  const stop = order.delivery;
  const where = place(stop.company, stop.location);
  if (stop.delivered) {
    return [
      p("Order ", ref, " has been delivered."),
      rows(["Delivered to", where], ["Driver arrived", emailDate(stop.deliveredAt)], ["Driver departed", emailDate(stop.departedAt)]),
    ];
  }
  return [
    p("Order ", ref, " has not been delivered yet."),
    rows(
      ["Picked up", emailDate(order.pickup.departedAt)],
      ["Delivering to", where],
      ["Scheduled delivery", emailDate(stop.scheduledAt)],
    ),
  ];
}

function podBlocks(order: OrderInquiry, ref: Inline): Block[] {
  const pod = order.pod;
  if (pod.available) {
    const signedAt = emailDate(pod.signedAt);
    return [
      p("Here is the proof of delivery for order ", ref, "."),
      rows(
        ["Delivered to", place(order.delivery.company, order.delivery.location)],
        ["POD name", pod.receivedBy?.trim()],
        ["POD date/time", signedAt],
        // Without a POD time, the delivery time says when it was signed for.
        ["Delivered", signedAt ? null : emailDate(order.delivery.deliveredAt)],
      ),
    ];
  }
  if (order.delivery.delivered) {
    return [
      p("Order ", ref, " has been delivered, but its proof of delivery is not on file yet. We will send it over as soon as it is."),
      rows(["Delivered", emailDate(order.delivery.deliveredAt)]),
    ];
  }
  return [
    p("Order ", ref, " has not been delivered yet, so there is no proof of delivery yet."),
    rows(["Scheduled delivery", emailDate(order.delivery.scheduledAt)]),
  ];
}

function chargesBlocks(order: OrderInquiry, ref: Inline, money: (n: number) => string): Block[] {
  if (!order.charges.finalized) {
    return [
      p(
        "The charges for order ",
        ref,
        " are still being finalized. We will follow up with the final amount as soon as they are complete.",
      ),
    ];
  }
  return [p("The final charges for order ", ref, " come to ", { strong: money(order.charges.total) }, ".")];
}

function breakdownBlocks(order: OrderInquiry, ref: Inline, money: (n: number) => string): Block[] {
  const b = order.charges.breakdown;
  if (!b) return chargesBlocks(order, ref, money);
  const itemized = b.source === "review_order";
  const line = (l: ChargeLine, label = l.label): [string, string] => {
    const detail = itemized ? customerDetail(l.detail) : null;
    return [detail ? `${label} (${detail})` : label, money(l.amount)];
  };
  const nonZero = (lines: ChargeLine[]) => lines.filter((l) => Math.round(l.amount * 100) !== 0);

  const fuel = nonZero(b.surcharges.filter((s) => s.fuel === true));
  const charged: [string, string][] = [
    // Orders priced only by extras have a $0.00 base; a customer needn't see it.
    ...(b.base !== null && Math.round(b.base * 100) !== 0 ? [["Base charge", money(b.base)] as [string, string]] : []),
    ...nonZero(b.accessorials).map((l) => line(l)),
    ...nonZero(b.extras).map((l) => line(l)),
    ...fuel.map((l) => line(l, fuel.length === 1 ? "Fuel surcharge" : `Fuel surcharge, ${l.label}`)),
    ...nonZero(b.surcharges.filter((s) => s.fuel !== true)).map((l) => line(l)),
    ...nonZero(b.taxesAndTolls).map((l) => line(l)),
  ];
  const total = b.grandTotal ?? order.charges.total;

  return [
    order.charges.finalized
      ? p("Here is the charge breakdown for order ", ref, ":")
      : p("Here are the charges for order ", ref, " so far. They are still being finalized:"),
    {
      kind: "rows",
      rows: [
        ...charged.map(([label, value]) => ({ label, value })),
        { label: order.charges.finalized ? "Total" : "Total so far", value: money(total), strong: true },
      ],
    },
  ];
}

function renderHtml(blocks: Block[]): string {
  const inline = (part: Inline) =>
    typeof part === "string" ? escapeHtml(part) : `<strong>${escapeHtml(part.strong)}</strong>`;
  return blocks
    .filter((block) => block.kind === "p" || block.rows.length > 0)
    .map((block) =>
      block.kind === "p"
        ? `<p>${block.parts.map(inline).join("")}</p>`
        : `<p>${block.rows
            .map(
              (row) =>
                `<strong>${escapeHtml(row.label)}:</strong> ${
                  row.strong ? `<strong>${escapeHtml(row.value)}</strong>` : escapeHtml(row.value)
                }`,
            )
            .join("<br>")}</p>`,
    )
    .join("");
}

function renderText(blocks: Block[]): string {
  return blocks
    .filter((block) => block.kind === "p" || block.rows.length > 0)
    .map((block) =>
      block.kind === "p"
        ? block.parts.map((part) => (typeof part === "string" ? part : part.strong)).join("")
        : block.rows.map((row) => `${row.label}: ${row.value}`).join("\n"),
    )
    .join("\n\n");
}

/**
 * The reply for one answer on the order card. `greetingName` is the
 * sender's first name (see firstNameForGreeting); without one the reply
 * opens with "Hello,". The signature is left to Missive.
 */
export function buildReplyTemplate(
  topic: ReplyTopic,
  order: OrderInquiry,
  { greetingName }: { greetingName?: string | null } = {},
): ReplyTemplate {
  const ref: Inline = { strong: order.referenceNumber };
  const currency = order.charges.currency || "USD";
  const money = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency }).format(n);

  const answer =
    topic === "pickup"
      ? pickupBlocks(order, ref)
      : topic === "delivery"
        ? deliveryBlocks(order, ref)
        : topic === "pod"
          ? podBlocks(order, ref)
          : topic === "charges"
            ? chargesBlocks(order, ref, money)
            : breakdownBlocks(order, ref, money);

  const blocks: Block[] = [
    p(greetingName ? `Hi ${greetingName},` : "Hello,"),
    ...answer,
    p("Please let us know if you need anything else."),
    p("Thank you!"),
  ];
  return { html: renderHtml(blocks), text: renderText(blocks) };
}
