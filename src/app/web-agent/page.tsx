"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { OrderInquiry } from "@/lib/xcelerator";
import { detectOrderReferences, type DetectedReference } from "@/lib/reference-detection";
import {
  MissiveEmailSense,
  isMissiveHost,
  openLinkInNewTab,
  replyAllInMissive,
  type MissiveSenseStatus,
} from "@/components/MissiveEmailSense";
import { buildReplyTemplate, firstNameForGreeting, REPLY_TOPIC_LABEL, type ReplyTemplate, type ReplyTopic } from "@/lib/reply-templates";
import { isOwnAddress } from "@/lib/reply-all";
import { EmailDocuments, type EmailDocumentList } from "@/components/EmailDocuments";
import { UploadDocumentsToOrder } from "@/components/UploadDocumentsToOrder";
import { ChargeBreakdown } from "@/components/ChargeBreakdown";
import { useOrderAttachments } from "@/components/useOrderAttachments";
import { useEmbedded } from "@/components/useEmbedded";

type LookupState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "success";
      order: OrderInquiry;
      /** Xcelerator account the order is in (e.g. "DHLIN"), when known. */
      account: string | null;
      /** Xcelerator's own id for the order, read off the order window. */
      orderTrackingId: string | null;
      /** The ClientPortal login that found the order; documents are attached through it. */
      foundViaCaller: string | null;
      /** The order's back-office Review Order screen (…/ReviewOrder?_p_Odata=<tracking id>). */
      reviewOrderUrl: string | null;
      /** e.g. "found under the QUKIN account instead of the default one" or "the default Xcelerator login is currently failing" — surfaced so a CSR knows to flag it rather than the app silently papering over it. */
      warning?: string;
    };

/** The last "Reply all" pressed on the order card and how it went. */
type ReplyAction =
  | { topic: ReplyTopic; status: "working" }
  /** `recipientsListed`: false when Missive didn't say who else was on the email. */
  | { topic: ReplyTopic; status: "opened"; recipientsListed: boolean }
  | { topic: ReplyTopic; status: "copied" }
  /** `copied`: whether the reply was copied to the clipboard instead. */
  | { topic: ReplyTopic; status: "error"; message: string; copied: boolean };

/**
 * Copies a reply as formatted text (so it pastes into an email with its bold
 * labels and line breaks), with the plain text alongside for plain editors.
 */
async function copyReply(template: ReplyTemplate): Promise<boolean> {
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([template.html], { type: "text/html" }),
        "text/plain": new Blob([template.text], { type: "text/plain" }),
      }),
    ]);
    return true;
  } catch {
    // Inside an iframe the Clipboard API is often blocked; copy a selection instead.
  }
  try {
    const holder = document.createElement("div");
    // The template's values are HTML-escaped when it is built.
    holder.innerHTML = template.html;
    holder.style.position = "fixed";
    holder.style.left = "-9999px";
    document.body.appendChild(holder);
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(holder);
    selection?.removeAllRanges();
    selection?.addRange(range);
    const ok = document.execCommand("copy");
    selection?.removeAllRanges();
    holder.remove();
    return ok;
  } catch {
    return false;
  }
}

function formatMaybeDate(value: string | null): string {
  if (!value) return "TBD";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "TBD" : date.toLocaleString(undefined, { hourCycle: "h23" });
}

function SearchIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
      <circle cx="9" cy="9" r="6" stroke="currentColor" strokeWidth="1.6" />
      <path d="M17 17l-3.8-3.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
      <path
        d="M5 10.2l3.2 3.2L15 6.6"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ClockIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
      <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10 6.2v3.8l2.4 1.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ChevronIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
      <path d="M5.5 7.75L10 12.25l4.5-4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ReplyAllIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
      <path d="M9.5 5.5L5.25 9.75 9.5 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6 5.5L1.75 9.75 6 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M5.75 9.75h5.5a5 5 0 0 1 5 5v.75" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/** The reply arrow under an answer's status icon: a reply-all with that answer filled in. */
function ReplyAllButton({
  topic,
  missiveHost,
  busy,
  onClick,
}: {
  topic: ReplyTopic;
  missiveHost: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  const title = missiveHost
    ? `Reply all with the ${REPLY_TOPIC_LABEL[topic]} answer. Opens a reply in Missive; nothing is sent.`
    : `Copy the ${REPLY_TOPIC_LABEL[topic]} answer as a formatted reply. Inside Missive this opens a reply all.`;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={title}
      aria-label={missiveHost ? `Reply all with the ${REPLY_TOPIC_LABEL[topic]} answer` : `Copy the ${REPLY_TOPIC_LABEL[topic]} reply`}
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-zinc-200 text-zinc-500 transition-colors hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-600 disabled:cursor-wait disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:border-indigo-700 dark:hover:bg-indigo-950 dark:hover:text-indigo-300"
    >
      <ReplyAllIcon className="h-3.5 w-3.5" />
    </button>
  );
}

/** What happened after "Reply all" was pressed, shown under that answer. */
function ReplyActionNote({ action }: { action: ReplyAction }) {
  if (action.status === "working") {
    return <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">Opening the reply…</p>;
  }
  if (action.status === "error") {
    return (
      <p className="mt-1.5 text-xs text-red-600 dark:text-red-400">
        {action.message}
        {action.copied ? " The reply was copied instead; paste it into a reply all." : ""}
      </p>
    );
  }
  return (
    <p className="mt-1.5 text-xs text-emerald-700 dark:text-emerald-400">
      {action.status === "copied"
        ? "Copied as a formatted reply. Paste it into your reply all."
        : action.recipientsListed
          ? "Reply all opened in Missive with this answer. Nothing was sent."
          : "Reply opened in Missive with this answer. Nothing was sent. Check the recipients: Missive didn't list who else was on the email."}
    </p>
  );
}

function CopyIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
      <rect x="7.25" y="7.25" width="9" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4.25 12.5v-7a1.5 1.5 0 0 1 1.5-1.5h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

type BadgeTone = "emerald" | "amber" | "zinc" | "indigo";

const BADGE_TONE_CLASSES: Record<BadgeTone, string> = {
  emerald: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300",
  amber: "bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-300",
  zinc: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  indigo: "bg-indigo-100 text-indigo-700 dark:bg-indigo-900/60 dark:text-indigo-300",
};

function Badge({ tone, children }: { tone: BadgeTone; children: ReactNode }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${BADGE_TONE_CLASSES[tone]}`}
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
      {children}
    </span>
  );
}

function Field({ label, value }: { label: string; value: ReactNode }) {
  if (value === null || value === undefined || value === "") return null;
  return (
    <div>
      <p className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
        {label}
      </p>
      <p className="mt-0.5 text-sm text-zinc-800 dark:text-zinc-200">{value}</p>
    </div>
  );
}

function formatFullAddress(
  street: string | null,
  street2: string | null,
  location: string,
  zip: string | null,
): string | null {
  const lines = [street, street2].filter(Boolean).join(", ");
  const cityStateZip = [location, zip].filter(Boolean).join(" ");
  const combined = [lines, cityStateZip].filter(Boolean).join(", ");
  return combined || null;
}

function formatContact(contact: string | null, phone: string | null, email: string | null): string | null {
  return [contact, phone, email].filter(Boolean).join(" · ") || null;
}

function formatWeight(value: number | null): string | null {
  if (value === null || value === 0) return null;
  return `${value} lb`;
}

function formatDims(pkg: { length: number | null; width: number | null; height: number | null }): string | null {
  if (pkg.length === null || pkg.width === null || pkg.height === null) return null;
  return `${pkg.length} x ${pkg.width} x ${pkg.height} in`;
}

/** A stop's arrival or departure time, or what to say when there is none. */
function formatStopTime(value: string | null, missing: string): string {
  return value ? formatMaybeDate(value) : missing;
}

function StatusRow({
  label,
  answer,
  positive,
  times,
  action,
  note,
}: {
  label: string;
  /** Optional line under the label; left out once the stop is done (the times say it). */
  answer?: string;
  positive: boolean;
  /** Arrival and departure lines shown under the answer, already formatted. */
  times?: { arrived: string; departed: string };
  /** Shown under the status icon (the reply-all button). */
  action?: ReactNode;
  /** Shown under the answer (what the reply-all button did). */
  note?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3 py-3.5">
      <div className="mt-0.5 flex shrink-0 flex-col items-center gap-2">
        <span
          className={`flex h-6 w-6 items-center justify-center rounded-full ${
            positive
              ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300"
              : "bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-300"
          }`}
        >
          {positive ? <CheckIcon className="h-3.5 w-3.5" /> : <ClockIcon className="h-3.5 w-3.5" />}
        </span>
        {action}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{label}</p>
        {answer && <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">{answer}</p>}
        {times && (
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
            <dt className="text-zinc-500 dark:text-zinc-400">Arrived</dt>
            <dd className="text-zinc-800 dark:text-zinc-200">{times.arrived}</dd>
            <dt className="text-zinc-500 dark:text-zinc-400">Departed</dt>
            <dd className="text-zinc-800 dark:text-zinc-200">{times.departed}</dd>
          </dl>
        )}
        {note}
      </div>
    </div>
  );
}

export default function WebAgentHome() {
  const embedded = useEmbedded();
  // Card padding shrinks in embed mode, where the page sits in a narrow panel.
  const card = embedded ? "p-4" : "p-6";
  const [referenceNumber, setReferenceNumber] = useState("");
  const [state, setState] = useState<LookupState>({ status: "idle" });
  const [linkCopied, setLinkCopied] = useState(false);
  // Shipment details start collapsed; each new lookup collapses them again.
  const [showShipmentDetails, setShowShipmentDetails] = useState(false);
  const [live, setLive] = useState<boolean | null>(null);
  // Whether Missive is hosting this page: only then can "Reply all" open a
  // reply there; otherwise it copies the reply.
  const [missiveHost, setMissiveHost] = useState(false);
  const [replyAction, setReplyAction] = useState<ReplyAction | null>(null);
  // Who sent the email open in Missive, for the reply's greeting. Null when
  // no single email is open (and always outside Missive).
  const openEmailRef = useRef<{ from: string; fromName: string; conversationId: string } | null>(null);

  // Order/reference detection: MissiveEmailSense below senses whichever
  // email the CSR currently has open in Missive; opening an email with a
  // reference in it starts the lookup right away, so the answer is usually
  // there by the time the email is read. Outside Missive the CSR types the
  // reference into the search box (this page has no paste-an-email box).
  const [detectedRefs, setDetectedRefs] = useState<DetectedReference[]>([]);
  // Tracks the value we last auto-filled so re-detecting doesn't fight a
  // value the CSR has since edited by hand in the search box.
  const lastAutoFilledRef = useRef<string | null>(null);
  // The reference last looked up because an email was opened, so reopening
  // or re-sensing the same email doesn't start the same lookup again.
  const lastAutoLookedUpRef = useRef<string | null>(null);
  // Numbers each lookup. Opening another email starts a new lookup while the
  // previous one may still be running; only the newest one may show its result.
  const lookupSeqRef = useRef(0);
  // The Missive email whose attachments and document links are listed;
  // scanId changes on every scan (Rescan included) so the list reloads.
  const [emailScan, setEmailScan] = useState<{ conversationId: string; scanId: number } | null>(null);
  // That email's documents as the documents panel loaded them, for the link
  // under the search box and the order card's "Upload documents" button.
  const [emailDocs, setEmailDocs] = useState<EmailDocumentList | null>(null);

  useEffect(() => {
    fetch("/api/config")
      .then((res) => res.json())
      .then((data) => setLive(Boolean(data.live)))
      .catch(() => setLive(false));
  }, []);

  async function handleLookup(refOverride?: string) {
    const ref = (refOverride ?? referenceNumber).trim();
    if (!ref) return;
    const seq = ++lookupSeqRef.current;
    const current = () => seq === lookupSeqRef.current;

    setReferenceNumber(ref);
    setState({ status: "loading" });
    setShowShipmentDetails(false);
    setReplyAction(null);

    try {
      const res = await fetch(`/api/web-agent/orders/${encodeURIComponent(ref)}`);
      if (!current()) return;
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (!current()) return;
        const baseMessage = body?.error ?? `Lookup failed (${res.status})`;
        setState({
          status: "error",
          message: body?.warning ? `${baseMessage}. ${body.warning}` : baseMessage,
        });
        return;
      }
      const body: {
        order: OrderInquiry;
        foundViaCaller: string | null;
        account?: string | null;
        orderTrackingId: string | null;
        reviewOrderUrl?: string | null;
        warning?: string;
      } = await res.json();
      if (!current()) return;
      setState({
        status: "success",
        order: body.order,
        account: body.account ?? null,
        orderTrackingId: body.orderTrackingId ?? null,
        foundViaCaller: body.foundViaCaller ?? null,
        reviewOrderUrl: body.reviewOrderUrl ?? null,
        warning: body.warning,
      });
    } catch {
      if (current()) setState({ status: "error", message: "Network error — please try again." });
    }
  }

  // "Reply all" on one answer of the order card: the answer as a templated,
  // formatted reply. Inside Missive it opens a reply to everyone on the open
  // email with the reply in it (never sent from here); elsewhere, or when
  // Missive refuses, the reply is copied to paste into an email.
  async function handleReplyAll(topic: ReplyTopic, forOrder: OrderInquiry) {
    const seq = lookupSeqRef.current;
    const stillShown = () => seq === lookupSeqRef.current;
    const email = openEmailRef.current;
    // An email we sent ourselves (the latest in the thread) gets a plain "Hello,".
    const greetingName = email && !isOwnAddress(email.from) ? firstNameForGreeting(email.fromName) : null;
    const template = buildReplyTemplate(topic, forOrder, { greetingName });
    setReplyAction({ topic, status: "working" });

    if (isMissiveHost()) {
      try {
        const { recipientsListed } = await replyAllInMissive(template.html, email?.conversationId ?? null);
        if (stillShown()) setReplyAction({ topic, status: "opened", recipientsListed });
      } catch (error) {
        const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
        const copied = await copyReply(template);
        if (stillShown()) {
          setReplyAction({
            topic,
            status: "error",
            message: `Missive didn't open the reply (${(message || "no answer from Missive").replace(/\.+$/, "")}).`,
            copied,
          });
        }
      }
      return;
    }

    const copied = await copyReply(template);
    if (!stillShown()) return;
    setReplyAction(
      copied
        ? { topic, status: "copied" }
        : { topic, status: "error", message: "The browser blocked copying the reply.", copied: false },
    );
  }

  async function handleCopy(text: string, onCopied: (copied: boolean) => void) {
    // Inside an iframe the Clipboard API is often blocked unless the parent
    // grants allow="clipboard-write", so fall back to the older copy command.
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      try {
        const area = document.createElement("textarea");
        area.value = text;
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
      onCopied(true);
      setTimeout(() => onCopied(false), 1500);
    }
  }

  // Scans the Missive-sensed email text and, when a new top candidate shows
  // up, drops it into the search box. It only sets state and returns the top
  // candidate; starting a lookup is up to the caller. The search box stays a
  // normal controlled input, so the CSR can freely retype or correct it.
  function applyDetectedText(text: string): string | null {
    const detected = detectOrderReferences(text);
    setDetectedRefs(detected);

    const top = detected[0];
    if (top && top.value !== lastAutoFilledRef.current) {
      lastAutoFilledRef.current = top.value;
      setReferenceNumber(top.value);
    }
    return top?.value ?? null;
  }

  // Called by MissiveEmailSense whenever the CSR opens a different email in
  // Missive: runs detection and looks the top reference up straight away.
  function handleMissiveEmailText(
    text: string,
    meta: { subject: string; from: string; fromName: string; body: string; conversationId: string },
  ) {
    openEmailRef.current = { from: meta.from, fromName: meta.fromName, conversationId: meta.conversationId };
    setEmailScan((prev) => ({ conversationId: meta.conversationId, scanId: (prev?.scanId ?? 0) + 1 }));
    const top = applyDetectedText(text);
    if (top && top !== lastAutoLookedUpRef.current) {
      lastAutoLookedUpRef.current = top;
      void handleLookup(top);
    }
  }

  // Lets the CSR pick a different detected candidate (when the top guess
  // wasn't the right one) without touching the email text itself.
  function applyDetectedReference(value: string) {
    lastAutoFilledRef.current = value;
    setReferenceNumber(value);
  }

  const order = state.status === "success" ? state.order : null;
  const orderAccount = state.status === "success" ? state.account : null;
  const orderTrackingId = state.status === "success" ? state.orderTrackingId : null;
  const reviewOrderLink = state.status === "success" ? state.reviewOrderUrl : null;
  const lookupWarning = state.status === "success" ? state.warning : null;
  const attachTarget =
    state.status === "success" && state.orderTrackingId && state.foundViaCaller
      ? { reference: state.order.referenceNumber, orderTrackingId: state.orderTrackingId, caller: state.foundViaCaller }
      : null;
  // Attaching the email's documents to that order, shared by the order card's
  // "Upload documents" button and the documents panel's per-file buttons.
  const attachments = useOrderAttachments(emailScan?.conversationId ?? null, emailScan?.scanId ?? 0, attachTarget);
  // Each answer on the order card has its own "Reply all" (Brett's reply arrows).
  const replyButton = (topic: ReplyTopic) =>
    order ? (
      <ReplyAllButton
        topic={topic}
        missiveHost={missiveHost}
        busy={replyAction?.status === "working"}
        onClick={() => void handleReplyAll(topic, order)}
      />
    ) : null;
  const replyNote = (topic: ReplyTopic) =>
    replyAction?.topic === topic ? <ReplyActionNote action={replyAction} /> : null;

  return (
    <div className="flex flex-1 flex-col bg-gradient-to-b from-zinc-50 to-white font-sans dark:from-zinc-950 dark:to-zinc-900">
      <main
        className={`mx-auto flex w-full max-w-5xl flex-1 flex-col ${embedded ? "gap-4 px-3 py-3" : "gap-8 px-6 py-10"}`}
      >
        <header className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className={`flex ${embedded ? "h-8 w-8 text-sm" : "h-10 w-10 text-base"} shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-indigo-700 font-bold text-white shadow-sm dark:from-indigo-400 dark:to-indigo-600`}>
              X
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className={`${embedded ? "text-base" : "text-xl"} font-semibold tracking-tight text-zinc-900 dark:text-zinc-50`}>
                  Xcelerator Query Brain
                </h1>
                <Badge tone="indigo">Web agent</Badge>
              </div>
              {!embedded && (
                <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">
                  A browser agent signs in to the Xcelerator portal and reads the order off the screen, with no API calls.
                </p>
              )}
            </div>
            {!embedded && (
            <Link
              href="/"
              className="ml-auto text-xs font-medium text-zinc-400 hover:text-indigo-600 hover:underline dark:hover:text-indigo-400"
            >
              API version
            </Link>
            )}
            {!embedded && process.env.NODE_ENV !== "production" && (
              <Link
                href="/debug"
                className="text-xs font-medium text-zinc-400 hover:text-indigo-600 hover:underline dark:hover:text-indigo-400"
              >
                Debug
              </Link>
            )}
          </div>
        </header>

        <section className="rounded-2xl border border-zinc-200/70 bg-white p-4 shadow-sm dark:border-zinc-800/70 dark:bg-zinc-900 sm:p-5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleLookup();
            }}
            className="flex flex-col gap-2 sm:flex-row"
          >
            <div className="relative flex-1">
              <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
              <input
                value={referenceNumber}
                onChange={(e) => setReferenceNumber(e.target.value)}
                placeholder="Reference or order ID, e.g. REF-1003 or 105.081826"
                className="w-full rounded-xl border border-zinc-300 bg-white py-2.5 pl-9 pr-3 text-sm text-zinc-900 outline-none transition-shadow focus:border-indigo-500 focus:ring-4 focus:ring-indigo-500/15 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100 dark:focus:border-indigo-400"
              />
            </div>
            <button
              type="submit"
              disabled={state.status === "loading" || !referenceNumber.trim()}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-indigo-500 dark:hover:bg-indigo-400"
            >
              {state.status === "loading" ? (
                <>
                  <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                  Agent browsing…
                </>
              ) : (
                <>
                  <SearchIcon className="h-4 w-4" />
                  Look up
                </>
              )}
            </button>
          </form>

          <div className="mt-3 flex flex-col gap-2">
            {/* Primary path: senses whichever email is open in Missive and
                fills the search box above automatically — no paste needed. */}
            <MissiveEmailSense
              onEmailText={handleMissiveEmailText}
              onStatusChange={(status: MissiveSenseStatus) => {
                // Missive sets its id on init, before it reports an open email.
                setMissiveHost(isMissiveHost());
                // No single email open any more: drop the old email's documents.
                if (status === "waiting" || status === "empty") {
                  setEmailScan(null);
                  setEmailDocs(null);
                }
                // Only an email that was read is greeted by name; "ready" is
                // reported after the email itself, so it must not clear it.
                if (status !== "ready") openEmailRef.current = null;
              }}
              pasteFallback={false}
            />

            {detectedRefs.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-zinc-500 dark:text-zinc-400">Detected:</span>
                {detectedRefs.map((ref) => (
                  <button
                    key={ref.value}
                    type="button"
                    title={ref.reason}
                    onClick={() => applyDetectedReference(ref.value)}
                    className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                      referenceNumber === ref.value
                        ? "border-indigo-500 bg-indigo-50 text-indigo-700 dark:border-indigo-400 dark:bg-indigo-950 dark:text-indigo-300"
                        : "border-zinc-300 text-zinc-600 hover:border-indigo-400 hover:text-indigo-600 dark:border-zinc-700 dark:text-zinc-300 dark:hover:border-indigo-500 dark:hover:text-indigo-400"
                    }`}
                  >
                    {ref.value}
                  </button>
                ))}
              </div>
            )}

          </div>

        </section>

        {live === false && (
          <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-300">
            No Xcelerator caller is configured, so the web agent has nothing to sign in with. Set
            XCELERATOR_CALLER_1_USERNAME and XCELERATOR_CALLER_1_PASSWORD.
          </p>
        )}

        {state.status === "error" && (
          <p className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900/60 dark:bg-red-950 dark:text-red-300">
            {state.message}
          </p>
        )}

        {order && lookupWarning && (
          <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950 dark:text-amber-300">
            {lookupWarning}
          </p>
        )}

        {state.status === "idle" && (
          <div className={`flex flex-col items-center gap-3 rounded-2xl border border-dashed border-zinc-300 bg-white/60 px-6 ${embedded ? "py-6" : "py-16"} text-center dark:border-zinc-700 dark:bg-zinc-900/40`}>
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-indigo-50 text-indigo-600 dark:bg-indigo-950 dark:text-indigo-400">
              <SearchIcon className="h-5 w-5" />
            </div>
            <div>
              <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                Look up an order to get started
              </p>
              <p className="mx-auto mt-1 max-w-sm text-sm text-zinc-500 dark:text-zinc-400">
                Enter a reference number or Xcelerator tracking ID above to see pickup,
                delivery, POD, and charge status.
              </p>
            </div>
          </div>
        )}

        {state.status === "loading" && (
          <div className={`animate-pulse rounded-2xl border border-zinc-200/70 bg-white ${card} dark:border-zinc-800/70 dark:bg-zinc-900`}>
            <div className="h-4 w-56 rounded-full bg-zinc-200 dark:bg-zinc-800" />
            <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
              The agent is signing in and searching the portal. This usually takes 20 to 90 seconds.
            </p>
            <div className="mt-6 space-y-4">
              <div className="h-3 w-full rounded-full bg-zinc-100 dark:bg-zinc-800" />
              <div className="h-3 w-5/6 rounded-full bg-zinc-100 dark:bg-zinc-800" />
              <div className="h-3 w-2/3 rounded-full bg-zinc-100 dark:bg-zinc-800" />
            </div>
          </div>
        )}

        {order && (
          <div className="flex flex-col gap-6">
            <section className={`rounded-2xl border border-zinc-200/70 bg-white ${card} shadow-sm dark:border-zinc-800/70 dark:bg-zinc-900`}>
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                  {order.referenceNumber}
                </h2>
                {orderAccount && <Badge tone="zinc">Account {orderAccount}</Badge>}
                {orderTrackingId && <Badge tone="zinc">Tracking ID {orderTrackingId}</Badge>}
              </div>
              {reviewOrderLink && (
                <div className="mt-2 flex min-w-0 items-center gap-2 text-sm">
                  <span className="shrink-0 text-zinc-500 dark:text-zinc-400">Review Order:</span>
                  <a
                    href={reviewOrderLink}
                    onClick={openLinkInNewTab}
                    rel="noopener noreferrer"
                    title="Opens the order in the Xcelerator back office (needs a back-office login)"
                    className="min-w-0 truncate text-indigo-600 underline decoration-indigo-300 underline-offset-2 hover:text-indigo-500 dark:text-indigo-400"
                  >
                    {reviewOrderLink}
                  </a>
                  <button
                    type="button"
                    onClick={() => handleCopy(reviewOrderLink, setLinkCopied)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-zinc-300 px-2 py-1 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  >
                    <CopyIcon className="h-3.5 w-3.5" />
                    {linkCopied ? "Copied!" : "Copy"}
                  </button>
                </div>
              )}
              {attachments.target && emailScan && (
                <UploadDocumentsToOrder
                  key={`${emailScan.conversationId}|${attachments.target.orderTrackingId}|${attachments.target.caller}`}
                  attachments={attachments}
                  list={emailDocs}
                  onShowDocuments={() =>
                    document.getElementById("email-documents")?.scrollIntoView({ behavior: "smooth" })
                  }
                />
              )}
              <div className="mt-2 divide-y divide-zinc-100 dark:divide-zinc-800">
                <StatusRow
                  label="Has the driver arrived at pickup?"
                  positive={order.pickup.arrived}
                  answer={
                    order.pickup.arrived
                      ? undefined
                      : `Not yet — scheduled for ${formatMaybeDate(order.pickup.scheduledAt)} at ${order.pickup.location}`
                  }
                  times={{
                    arrived: formatStopTime(order.pickup.arrivedAt, order.pickup.arrived ? "Not recorded" : "Not yet"),
                    departed: formatStopTime(
                      order.pickup.departedAt,
                      order.delivery.delivered || order.delivery.deliveredAt ? "Not recorded" : "Not yet",
                    ),
                  }}
                  action={replyButton("pickup")}
                  note={replyNote("pickup")}
                />
                <StatusRow
                  label="Has this order been delivered?"
                  positive={order.delivery.delivered}
                  answer={
                    order.delivery.delivered
                      ? undefined
                      : `Not yet — scheduled for ${formatMaybeDate(order.delivery.scheduledAt)} at ${order.delivery.location}`
                  }
                  times={{
                    arrived: formatStopTime(
                      order.delivery.deliveredAt,
                      order.delivery.delivered ? "Not recorded" : "Not yet",
                    ),
                    departed: formatStopTime(order.delivery.departedAt, "Not yet"),
                  }}
                  action={replyButton("delivery")}
                  note={replyNote("delivery")}
                />
                <div className="flex items-start gap-3 py-3.5">
                  <div className="mt-0.5 flex shrink-0 flex-col items-center gap-2">
                    <span
                      className={`flex h-6 w-6 items-center justify-center rounded-full ${
                        order.pod.available
                          ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-300"
                          : "bg-amber-100 text-amber-700 dark:bg-amber-900/60 dark:text-amber-300"
                      }`}
                    >
                      {order.pod.available ? (
                        <CheckIcon className="h-3.5 w-3.5" />
                      ) : (
                        <ClockIcon className="h-3.5 w-3.5" />
                      )}
                    </span>
                    {replyButton("pod")}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">POD information</p>
                    {order.pod.available ? (
                      <>
                        <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">
                          {order.pod.receivedBy ? `POD name: ${order.pod.receivedBy}` : "POD on file, no name entered"}
                        </p>
                        <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">
                          POD date/time: {order.pod.signedAt ? formatMaybeDate(order.pod.signedAt) : "not entered"}
                        </p>
                        {order.pod.documentUrl?.startsWith("http") && (
                          <a
                            href={order.pod.documentUrl}
                            onClick={openLinkInNewTab}
                            rel="noopener noreferrer"
                            className="mt-1 inline-block text-sm text-indigo-600 underline decoration-indigo-300 underline-offset-2 hover:text-indigo-500 dark:text-indigo-400"
                          >
                            View POD document
                          </a>
                        )}
                        {order.pod.documentUrl?.startsWith("data:") && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={order.pod.documentUrl}
                            alt="POD signature"
                            className="mt-2 h-16 rounded-lg border border-zinc-200 bg-white dark:border-zinc-800"
                          />
                        )}
                      </>
                    ) : (
                      <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">
                        Not yet available
                        {order.pod.receivedBy ? ` (POD name entered: ${order.pod.receivedBy})` : ""}
                      </p>
                    )}
                    {replyNote("pod")}
                  </div>
                </div>
                <StatusRow
                  label="Final charges"
                  positive={order.charges.finalized}
                  answer={
                    order.charges.finalized
                      ? new Intl.NumberFormat("en-US", {
                          style: "currency",
                          currency: order.charges.currency,
                        }).format(order.charges.total)
                      : "Still being finalized"
                  }
                  action={replyButton("charges")}
                  note={replyNote("charges")}
                />
                {order.charges.breakdown && (
                  <div className="flex items-start gap-3 pb-3.5">
                    <div className="flex w-6 shrink-0 justify-center pt-2">{replyButton("breakdown")}</div>
                    <div className="min-w-0 flex-1">
                      <ChargeBreakdown
                        breakdown={order.charges.breakdown}
                        currency={order.charges.currency}
                        className=""
                      />
                      {replyNote("breakdown")}
                    </div>
                  </div>
                )}
              </div>
            </section>

            <section className={`rounded-2xl border border-zinc-200/70 bg-white ${card} shadow-sm dark:border-zinc-800/70 dark:bg-zinc-900`}>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                <button
                  type="button"
                  onClick={() => setShowShipmentDetails((open) => !open)}
                  aria-expanded={showShipmentDetails}
                  aria-controls="shipment-details"
                  title={showShipmentDetails ? "Hide shipment details" : "Show shipment details"}
                  className="group flex w-full items-center justify-between gap-3 text-left"
                >
                  Shipment details
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-300 text-zinc-600 transition-colors group-hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:group-hover:bg-zinc-800">
                    <ChevronIcon
                      className={`h-4 w-4 transition-transform ${showShipmentDetails ? "rotate-180" : ""}`}
                    />
                  </span>
                </button>
              </h2>

              {showShipmentDetails && (
                <div id="shipment-details" className="mt-4">
                  <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                    <Field label="Reference 2" value={order.referenceNumber2} />
                    <Field label="Reference 3" value={order.referenceNumber3} />
                    <Field label="Reference 4" value={order.referenceNumber4} />
                    <Field label="Invoice #" value={order.invoiceNumber} />
                    <Field label="Order type" value={order.orderType} />
                    <Field label="Service" value={order.service} />
                    <Field label="Vehicle" value={order.vehicle} />
                    <Field label="Third-party tracking #" value={order.thirdPartyTrackingRefNo} />
                  </div>

                  <div className="mt-5 grid gap-4 border-t border-zinc-100 pt-4 dark:border-zinc-800 sm:grid-cols-2">
                    <div className="space-y-3">
                      <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
                        Shipper
                      </p>
                      <Field label="Company" value={order.pickup.company} />
                      <Field
                        label="Address"
                        value={formatFullAddress(
                          order.pickup.street,
                          order.pickup.street2,
                          order.pickup.location,
                          order.pickup.zip,
                        )}
                      />
                      <Field
                        label="Contact"
                        value={formatContact(order.pickup.contact, order.pickup.phone, order.pickup.email)}
                      />
                      <Field label="Pickup Target" value={formatMaybeDate(order.pickup.scheduledTo)} />
                      <Field
                        label="Pickup Arrival"
                        value={order.pickup.arrivedAt ? formatMaybeDate(order.pickup.arrivedAt) : null}
                      />
                      <Field
                        label="Pickup Departure"
                        value={order.pickup.departedAt ? formatMaybeDate(order.pickup.departedAt) : null}
                      />
                      <Field label="Special instructions" value={order.pickup.specialInstructions} />
                    </div>
                    <div className="space-y-3">
                      <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400 dark:text-zinc-500">
                        Consignee
                      </p>
                      <Field label="Company" value={order.delivery.company} />
                      <Field
                        label="Address"
                        value={formatFullAddress(
                          order.delivery.street,
                          order.delivery.street2,
                          order.delivery.location,
                          order.delivery.zip,
                        )}
                      />
                      <Field
                        label="Contact"
                        value={formatContact(order.delivery.contact, order.delivery.phone, order.delivery.email)}
                      />
                      <Field label="Delivery Target" value={formatMaybeDate(order.delivery.scheduledTo)} />
                      <Field
                        label="Delivery Arrival"
                        value={order.delivery.deliveredAt ? formatMaybeDate(order.delivery.deliveredAt) : null}
                      />
                      <Field
                        label="Delivery Departure"
                        value={order.delivery.departedAt ? formatMaybeDate(order.delivery.departedAt) : null}
                      />
                      <Field label="Special instructions" value={order.delivery.specialInstructions} />
                    </div>
                  </div>

                  {(order.shipment.pieces || order.shipment.weight || order.shipment.declaredValue) && (
                    <div className="mt-5 grid grid-cols-2 gap-4 border-t border-zinc-100 pt-4 dark:border-zinc-800 sm:grid-cols-3">
                      <Field label="Pieces" value={order.shipment.pieces} />
                      <Field label="Total weight" value={formatWeight(order.shipment.weight)} />
                      <Field
                        label="Declared value"
                        value={
                          order.shipment.declaredValue
                            ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
                                order.shipment.declaredValue,
                              )
                            : null
                        }
                      />
                    </div>
                  )}

                  {order.shipment.packages.length > 0 && (
                    <div className="mt-5 overflow-x-auto border-t border-zinc-100 pt-4 dark:border-zinc-800">
                      <table className="w-full min-w-[420px] border-collapse text-left text-sm">
                        <thead className="text-xs uppercase text-zinc-500 dark:text-zinc-400">
                          <tr>
                            <th className="py-1 pr-4 font-medium">Package</th>
                            <th className="py-1 pr-4 font-medium">Ref #</th>
                            <th className="py-1 pr-4 font-medium">Weight</th>
                            <th className="py-1 font-medium">Dimensions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                          {order.shipment.packages.map((pkg, i) => (
                            <tr key={pkg.refNo ?? i}>
                              <td className="py-2 pr-4 text-zinc-800 dark:text-zinc-200">{pkg.name ?? "—"}</td>
                              <td className="py-2 pr-4 text-zinc-800 dark:text-zinc-200">{pkg.refNo ?? "—"}</td>
                              <td className="py-2 pr-4 text-zinc-800 dark:text-zinc-200">
                                {formatWeight(pkg.weight) ?? "—"}
                              </td>
                              <td className="py-2 text-zinc-800 dark:text-zinc-200">{formatDims(pkg) ?? "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {(order.cod.amount || order.specialInstructions || order.documents.length > 0) && (
                    <div className="mt-5 grid grid-cols-2 gap-4 border-t border-zinc-100 pt-4 dark:border-zinc-800 sm:grid-cols-3">
                      <Field
                        label="COD"
                        value={
                          order.cod.amount
                            ? `${new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(order.cod.amount)}${order.cod.location ? ` (${order.cod.location})` : ""}`
                            : null
                        }
                      />
                      <Field label="Order-level instructions" value={order.specialInstructions} />
                      <Field
                        label="Documents"
                        value={
                          order.documents.length > 0
                            ? order.documents.map((doc) => doc.name ?? doc.fileFormat ?? "file").join(", ")
                            : null
                        }
                      />
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}

        <EmailDocuments
          conversationId={emailScan?.conversationId ?? null}
          scanId={emailScan?.scanId ?? 0}
          onLookup={(reference) => {
            applyDetectedReference(reference);
            void handleLookup(reference);
            // The result shows at the top of the page, above the documents.
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
          onList={setEmailDocs}
          attachments={attachments}
          cardClass={card}
        />
      </main>
    </div>
  );
}
