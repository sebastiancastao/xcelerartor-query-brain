"use client";

import Script from "next/script";
import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { extractUuids } from "@/lib/missive-id";
import { messageBodyText, newestBodyText } from "@/lib/missive-text";
import type { ThreadMessage } from "@/lib/quote-types";
import { replyAllFields, type ReplyAllFields } from "@/lib/reply-all";

export type MissiveSenseStatus =
  | "loading-script"
  | "not-embedded"
  | "waiting"
  | "scanning"
  | "ready"
  | "empty"
  | "not-configured"
  | "error";

type MissiveIframeAddress = { name?: string | null; address?: string | null };

/** A message as Missive's in-page API returns it with a conversation or from fetchMessages. */
type MissiveIframeMessage = {
  id?: string;
  subject?: string | null;
  preview?: string | null;
  body?: string | null;
  from_field?: MissiveIframeAddress | null;
  to_fields?: MissiveIframeAddress[] | null;
  cc_fields?: MissiveIframeAddress[] | null;
  reply_to_fields?: MissiveIframeAddress[] | null;
  /** Unix seconds. */
  delivered_at?: number | null;
};

type MissiveIframeConversation = {
  id: string;
  subject?: string | null;
  authors?: MissiveIframeAddress[] | null;
  latest_message?: MissiveIframeMessage | null;
  /** Documented by Missive, but it doesn't say when it is filled in. */
  messages?: MissiveIframeMessage[] | null;
  messages_count?: number;
};

type MissiveIframeApi = {
  on: (
    event: "change:conversations",
    callback: (payload: unknown) => void,
    options?: { retroactive?: boolean }
  ) => void;
  fetchConversations: (ids: string[]) => Promise<MissiveIframeConversation[]>;
  fetchMessages?: (ids: string[]) => Promise<MissiveIframeMessage[]>;
  /** Asks Missive to open a link in the user's browser. */
  openURL: (url: string) => void;
  /**
   * Opens a reply draft to the latest message of the open conversation; sends
   * it only when deliver is true. `mailto` takes the same fields as compose
   * (Missive doesn't document whether its recipients replace or add to the
   * reply's own).
   */
  reply: (options: { deliver?: boolean; mailto?: ReplyAllFields }) => Promise<unknown>;
  /** Inserts HTML in the currently selected composer. */
  insertHtml: (html: string) => Promise<unknown> | undefined;
  /** Set once Missive has initialized this page; null when it is open outside Missive. */
  id?: string | null;
};

declare global {
  interface Window {
    Missive?: MissiveIframeApi;
  }
}

/**
 * onClick for links that open in a new tab. Use it instead of
 * target="_blank": missive.js (loaded on every page that has this component)
 * catches clicks on target="_blank" links and asks Missive to open them, so
 * outside Missive, where nothing answers, those clicks did nothing. Without
 * the target attribute missive.js leaves the link alone, and this opens it
 * through Missive when Missive is hosting the page, else in a new tab.
 */
export function openLinkInNewTab(event: MouseEvent<HTMLAnchorElement>): void {
  event.preventDefault();
  const url = event.currentTarget.href;
  const missive = window.Missive;
  if (missive?.id && typeof missive.openURL === "function") {
    missive.openURL(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/** True when Missive is hosting this page, so its composer can be reached. */
export function isMissiveHost(): boolean {
  const missive = window.Missive;
  return Boolean(missive?.id && typeof missive.reply === "function" && typeof missive.insertHtml === "function");
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Plain text as the paragraph HTML Missive uses for message bodies: blank lines split paragraphs, single newlines become line breaks. */
function textToEmailHtml(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n(?:[ \t]*\n)+/)
    .map((paragraph) => `<p>${paragraph.split("\n").map(escapeHtml).join("<br>")}</p>`)
    .join("");
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits for a Missive call, but no longer than `ms`: Missive may never answer some calls. */
async function settleWithin(promise: Promise<unknown> | undefined, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Opens a reply to the latest message of the email open in Missive and puts
 * `text` in it. Nothing is sent: the reply is opened with deliver false, so
 * the CSR reads it, edits it if needed, and sends it from Missive. The text
 * goes in through insertHtml, which Missive documents as HTML, so the
 * paragraphs survive; Missive does not document the format of a reply body.
 */
export async function insertIntoMissiveReply(text: string): Promise<void> {
  const missive = window.Missive;
  if (!missive || !isMissiveHost()) throw new Error("This page is not open inside Missive.");

  await settleWithin(missive.reply({ deliver: false }), 4000);
  await insertHtmlIntoNewReply(missive, textToEmailHtml(text));
}

/**
 * Opens a reply to the latest message of the email open in Missive, addressed
 * to everyone on it (see replyAllFields), and puts `html` in it. Nothing is
 * sent: the CSR checks the draft and sends it from Missive. Missive's API has
 * no reply-all, so the recipients go in through reply's mailto;
 * `recipientsListed` is false when Missive didn't say who was on the email,
 * and the reply then has only Missive's own recipients.
 */
export async function replyAllInMissive(
  html: string,
  conversationId: string | null,
): Promise<{ recipientsListed: boolean }> {
  const missive = window.Missive;
  if (!missive || !isMissiveHost()) throw new Error("This page is not open inside Missive.");

  const message = conversationId ? await latestIframeMessage(conversationId) : null;
  const mailto = message ? replyAllFields(message) : null;
  await settleWithin(missive.reply(mailto ? { deliver: false, mailto } : { deliver: false }), 4000);
  await insertHtmlIntoNewReply(missive, html);
  return { recipientsListed: Boolean(mailto) };
}

/** The open email's latest message with its recipients, as Missive's in-page API gives it. */
async function latestIframeMessage(conversationId: string): Promise<MissiveIframeMessage | null> {
  const message = (await fetchIframeConversation(conversationId))?.latest_message ?? null;
  if (!message || message.to_fields || !message.id) return message;
  // The conversation may leave the recipients out; the message itself has them.
  const missive = window.Missive;
  if (typeof missive?.fetchMessages !== "function") return message;
  try {
    const fetched = await Promise.race([
      missive.fetchMessages([message.id]),
      wait(IFRAME_FETCH_TIMEOUT_MS).then(() => null),
    ]);
    return fetched?.find((m) => m?.id === message.id) ?? message;
  } catch {
    return message;
  }
}

/** Puts `html` into the reply Missive was just asked to open. */
async function insertHtmlIntoNewReply(missive: MissiveIframeApi, html: string): Promise<void> {
  // Give the new reply's composer a moment to become the selected one, and
  // retry if Missive says there is no composer yet.
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    await wait(attempt === 0 ? 300 : 600);
    try {
      await settleWithin(missive.insertHtml(html), 4000);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error(typeof lastError === "string" && lastError ? lastError : "Missive did not accept the text.");
}

type ConversationTextResponse = {
  email: { subject: string; body: string; from: string; fromName?: string; receivedAt: string } | null;
  error?: string;
};

type SensedEmail = { subject: string; from: string; fromName: string; body: string };

/** How long to wait for Missive's in-page API before asking the server instead. */
const IFRAME_FETCH_TIMEOUT_MS = 5000;

/** Missive's in-page view of a conversation, or null when it gave none in time. */
async function fetchIframeConversation(conversationId: string): Promise<MissiveIframeConversation | null> {
  const missive = window.Missive;
  if (typeof missive?.fetchConversations !== "function") return null;
  try {
    const conversations = await Promise.race([
      missive.fetchConversations([conversationId]),
      wait(IFRAME_FETCH_TIMEOUT_MS).then(() => null),
    ]);
    return conversations?.[0] ?? null;
  } catch {
    return null;
  }
}

/** Most earlier messages of a thread read for a quote, and most text kept from each. */
const THREAD_MESSAGES_MAX = 10;
const THREAD_MESSAGE_CHARS = 2500;

/**
 * The earlier messages of the open email's thread (the latest one left out,
 * since the page already has it), newest first, through Missive's in-page API,
 * which reads whatever the signed-in CSR can see. Bodies Missive leaves out of
 * the conversation are fetched by message id. Null when Missive gives no
 * message list, so the server can try its own token instead.
 */
export async function readMissiveThread(conversationId: string): Promise<ThreadMessage[] | null> {
  const conversation = await fetchIframeConversation(conversationId);
  const listed = conversation?.messages;
  if (!conversation || !Array.isArray(listed)) return null;
  // An empty list for a conversation with several messages means Missive didn't fill it in.
  if (listed.length === 0 && (conversation.messages_count ?? 0) > 1) return null;
  const latestId = conversation.latest_message?.id;
  let messages = listed.filter((m) => m && m.id !== latestId);
  if (!latestId) {
    // Without the latest message's id, drop the newest one by delivery time.
    const newest = Math.max(...messages.map((m) => m.delivered_at ?? 0));
    messages = messages.filter((m) => (m.delivered_at ?? 0) !== newest);
  }
  messages = messages
    .sort((a, b) => (b.delivered_at ?? 0) - (a.delivered_at ?? 0))
    .slice(0, THREAD_MESSAGES_MAX);

  const missive = window.Missive;
  const withoutBody = messages.filter((m) => m.id && !m.body).map((m) => m.id as string);
  if (withoutBody.length > 0 && typeof missive?.fetchMessages === "function") {
    try {
      const fetched = await Promise.race([missive.fetchMessages(withoutBody), wait(IFRAME_FETCH_TIMEOUT_MS).then(() => null)]);
      const bodies = new Map((fetched ?? []).map((m) => [m.id, m.body]));
      messages = messages.map((m) => (m.body || !m.id ? m : { ...m, body: bodies.get(m.id) ?? null }));
    } catch {
      // The previews below still say something.
    }
  }

  return messages
    .map((m) => {
      const address = m.from_field?.address ?? "";
      const name = m.from_field?.name ?? "";
      return {
        from: name && address ? `${name} <${address}>` : name || address,
        sentAt: m.delivered_at ? new Date(m.delivered_at * 1000).toISOString() : null,
        text: newestBodyText(m.body, THREAD_MESSAGE_CHARS) || (m.preview ?? "").trim(),
      };
    })
    .filter((m) => m.text);
}

/**
 * The open email as Missive's in-page API gives it. That API runs as
 * whoever is signed in to Missive, so it reads every email they can open.
 * The server's REST API token only sees what its own user can see, so it
 * is the fallback. `complete` is false when Missive left out the body; then
 * the server is asked, and `email` (subject and preview) is used if the
 * server can't read the email either.
 */
function emailFromIframe(conversation: MissiveIframeConversation | null): {
  email: SensedEmail | null;
  complete: boolean;
} {
  if (!conversation) return { email: null, complete: false };
  const message = conversation.latest_message;
  // A conversation with only chat comments has no latest message.
  if (!message) return { email: null, complete: conversation.messages_count === 0 };
  const body = messageBodyText(message.body).trim();
  return {
    email: {
      subject: message.subject ?? conversation.subject ?? "",
      from: message.from_field?.address ?? conversation.authors?.[0]?.address ?? "",
      fromName: message.from_field?.name ?? "",
      body: body || (message.preview ?? ""),
    },
    complete: Boolean(body),
  };
}

function statusLabel(
  status: MissiveSenseStatus,
  subject: string,
  errorMessage: string,
  pasteFallback: boolean,
  purpose: "order" | "quote",
): string {
  if (purpose === "quote") {
    switch (status) {
      case "not-embedded":
        return "Not opened inside Missive — paste a quote email below, or start a blank quote.";
      case "waiting":
        return "Open an email in Missive — a quote request in it is read and priced here.";
      case "empty":
        return "The selected email has no text to read.";
      case "not-configured":
        return "Missive isn't connected yet (set MISSIVE_API_TOKEN) — paste a quote email below instead.";
    }
  }
  switch (status) {
    case "loading-script":
      return "Connecting to Missive…";
    case "not-embedded":
      return pasteFallback
        ? "Not opened inside Missive — paste an email below to detect its order #."
        : "Not opened inside Missive — type an order # above.";
    case "waiting":
      return "Open an email in Missive — its order # will appear in the search box above.";
    case "scanning":
      return "Scanning the selected email…";
    case "ready":
      return "";
    case "empty":
      return "No order or reference number detected in the selected email.";
    case "not-configured":
      return pasteFallback
        ? "Missive isn't connected yet (set MISSIVE_API_TOKEN) — paste an email below instead."
        : "Missive isn't connected yet (set MISSIVE_API_TOKEN) — type an order # above.";
    case "error":
      return errorMessage || "Couldn't read the selected Missive email.";
    default:
      return "";
  }
}

// Senses whichever email conversation the CSR currently has open in Missive
// (when this page is embedded there as an integration panel) and reports its
// subject + body text up to the parent. It never picks a reference number or
// submits a lookup itself — the parent runs detection and only ever pre-fills
// the search box, which stays a normal, freely editable input.
export function MissiveEmailSense({
  onEmailText,
  onStatusChange,
  pasteFallback = true,
  purpose = "order",
}: {
  onEmailText: (
    text: string,
    meta: { subject: string; from: string; fromName: string; body: string; conversationId: string },
  ) => void;
  onStatusChange?: (status: MissiveSenseStatus) => void;
  /** Whether the page has a "paste an email" box for the status line to point to. */
  pasteFallback?: boolean;
  /** What the page does with the email, for the status wording: find its order, or price its quote. */
  purpose?: "order" | "quote";
}) {
  const [status, setStatus] = useState<MissiveSenseStatus>("loading-script");
  const [subject, setSubject] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [selectedConversationId, setSelectedConversationId] = useState("");

  const lastScannedIdRef = useRef<string | null>(null);
  const requestIdRef = useRef(0);
  const changeIdRef = useRef(0);
  const listenerRegisteredRef = useRef(false);

  useEffect(() => {
    onStatusChange?.(status);
    // onStatusChange is expected to be a stable callback from the parent;
    // re-running this effect only on status change avoids extra churn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  // `prefetched` is Missive's in-page view of the conversation when the caller
  // already has it; Rescan leaves it out so the email is read fresh.
  const scanConversation = useCallback(
    async (conversationId: string, prefetched?: MissiveIframeConversation | null) => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      setSelectedConversationId(conversationId);
      setStatus("scanning");
      setErrorMessage("");

      const report = (email: SensedEmail) => {
        setSubject(email.subject);
        setStatus("ready");
        onEmailText(`${email.subject}\n\n${email.body}`, { ...email, conversationId });
      };
      const showEmpty = () => {
        setSubject("");
        setStatus("empty");
      };

      const sensed = emailFromIframe(
        prefetched === undefined ? await fetchIframeConversation(conversationId) : prefetched,
      );
      if (requestId !== requestIdRef.current) return;
      if (sensed.complete) {
        if (sensed.email) report(sensed.email);
        else showEmpty();
        return;
      }
      // What Missive did give (subject, preview), for when the server can't do better.
      const partial = sensed.email && (sensed.email.subject || sensed.email.body) ? sensed.email : null;

      try {
        const response = await fetch(`/api/missive/conversation/${encodeURIComponent(conversationId)}`);
        const data = (await response.json().catch(() => ({}))) as Partial<ConversationTextResponse>;
        if (requestId !== requestIdRef.current) return;

        if (!response.ok && partial) {
          report(partial);
          return;
        }
        if (response.status === 501) {
          setStatus("not-configured");
          return;
        }
        if (!response.ok) {
          throw new Error(data.error ?? `status ${response.status}`);
        }
        if (!data.email) {
          if (partial) report(partial);
          else showEmpty();
          return;
        }

        report({
          subject: data.email.subject ?? "",
          from: data.email.from ?? "",
          fromName: data.email.fromName ?? "",
          body: data.email.body ?? "",
        });
      } catch (error) {
        if (requestId !== requestIdRef.current) return;
        if (partial) {
          report(partial);
          return;
        }
        setStatus("error");
        setErrorMessage(
          error instanceof Error ? error.message : "Couldn't read the selected Missive email."
        );
      }
    },
    [onEmailText]
  );

  const handleConversationChange = useCallback(
    async (payload: unknown) => {
      const changeId = ++changeIdRef.current;
      const ids = extractUuids(payload);

      if (ids.length !== 1) {
        requestIdRef.current += 1;
        lastScannedIdRef.current = null;
        setSelectedConversationId("");
        setSubject("");
        setStatus("waiting");
        return;
      }

      // One call gets both the canonical id and the email itself.
      const conversation = await fetchIframeConversation(ids[0]);
      // The CSR opened something else while Missive answered; that change scans instead.
      if (changeId !== changeIdRef.current) return;
      const conversationId = extractUuids(conversation?.id)[0] ?? ids[0];

      // Missive can re-fire "change:conversations" for the same still-open
      // email (e.g. a label change) — skip re-scanning it so we don't stomp
      // a value the CSR has since edited by hand in the search box.
      if (conversationId === lastScannedIdRef.current) return;
      lastScannedIdRef.current = conversationId;

      await scanConversation(conversationId, conversation);
    },
    [scanConversation]
  );

  const registerMissiveListener = useCallback(() => {
    if (listenerRegisteredRef.current) return;

    if (!window.Missive) {
      setStatus("not-embedded");
      return;
    }

    listenerRegisteredRef.current = true;
    setStatus("waiting");

    try {
      window.Missive.on(
        "change:conversations",
        (ids) => {
          void handleConversationChange(ids);
        },
        { retroactive: true }
      );
    } catch {
      setStatus("error");
      setErrorMessage("Missive did not expose the selected conversation to this page.");
    }
  }, [handleConversationChange]);

  return (
    <>
      <Script
        src="https://integrations.missiveapp.com/missive.js"
        strategy="afterInteractive"
        onReady={registerMissiveListener}
        onError={() => {
          setStatus("not-embedded");
        }}
      />
      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            status === "ready"
              ? "bg-emerald-500"
              : status === "scanning" || status === "loading-script"
                ? "animate-pulse bg-indigo-400"
                : status === "error"
                  ? "bg-red-400"
                  : "bg-zinc-300 dark:bg-zinc-600"
          }`}
        />
        {statusLabel(status, subject, errorMessage, pasteFallback, purpose) && (
          <span>{statusLabel(status, subject, errorMessage, pasteFallback, purpose)}</span>
        )}
        {selectedConversationId && status !== "scanning" && (
          <button
            type="button"
            onClick={() => void scanConversation(selectedConversationId)}
            className="font-medium text-zinc-500 underline decoration-zinc-300 underline-offset-2 hover:text-indigo-600 dark:text-zinc-400 dark:hover:text-indigo-400"
          >
            Rescan
          </button>
        )}
      </div>
    </>
  );
}
