"use client";

import { useEffect, useRef, useState } from "react";
import type { QuoteInputs } from "@/lib/quote-types";
import type { PlannedAddress, SavedXceleratorQuote, XceleratorAccount, XceleratorQuotePlan } from "@/lib/xcelerator-quote";

type SaveState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "preview"; plan: XceleratorQuotePlan }
  | { status: "saving"; plan: XceleratorQuotePlan }
  | { status: "saved"; saved: SavedXceleratorQuote }
  | { status: "error"; message: string };

export function accountLabel(a: Pick<XceleratorAccount, "accountNo" | "companyName">): string {
  return `[${a.accountNo}] ${a.companyName}`;
}

function addressLine(a: PlannedAddress): string {
  return [a.coName, a.street, `${a.city}, ${a.state} ${a.zip}`].filter(Boolean).join(", ");
}

const buttonClass =
  "inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium shadow-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50";

/**
 * The quote card's "Submit to Xcelerator" section, shown once a quote is
 * priced. Saves under the customer account chosen at the top of the card,
 * shows exactly what Xcelerator would store, and saves it as a quote only
 * when the CSR confirms. Only the order fields go to Xcelerator, with its
 * own miles: no price, so the account's pricing scheme rates it there. The card's own "Submit to Xcelerator" button (beside
 * Recalculate) bumps `submitRequest`, which scrolls here and starts the
 * check. Xcelerator keeps quotes under an account only, so a new customer
 * needs an account picked (for example a prospects account).
 */
export function XceleratorQuoteSave({
  inputs,
  pickupAddress,
  deliveryAddress,
  pieces,
  pallets,
  callerName,
  account,
  accountPending,
  unavailable,
  onPickAccount,
  submitRequest = 0,
}: {
  /** The inputs the quote was priced with: vehicle, weight, times, trip and miles. */
  inputs: QuoteInputs;
  pickupAddress: string | null;
  deliveryAddress: string | null;
  pieces: number | null;
  pallets: number | null;
  callerName: string;
  /** The customer account chosen on the card. */
  account: XceleratorAccount | null;
  /** The sender's account (or its extras list) is still being looked up. */
  accountPending: boolean;
  /** The back-office login isn't set on this deployment: submitting is switched off without a message. */
  unavailable: boolean;
  /** Takes the CSR to the card's account picker. */
  onPickAccount: () => void;
  /** Bumped by the card's "Submit to Xcelerator" button: scroll here and check the quote. */
  submitRequest?: number;
}) {
  const [save, setSave] = useState<SaveState>({ status: "idle" });
  // Set when Xcelerator answers 501 although the card thought it was connected.
  const [refused, setRefused] = useState(false);
  const off = unavailable || refused;
  const placesSet = Boolean(pickupAddress && deliveryAddress);
  const sectionRef = useRef<HTMLDivElement>(null);
  // The request already answered: a recalculated quote re-creates this section
  // with the card's current count, which must not start a check by itself.
  const handledRequest = useRef(submitRequest);
  const pendingSubmit = useRef(false);

  // The card's "Submit to Xcelerator" button: once the account is known,
  // check the quote with Xcelerator, or ask for the account.
  useEffect(() => {
    if (submitRequest !== handledRequest.current) {
      handledRequest.current = submitRequest;
      pendingSubmit.current = true;
      sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    if (!pendingSubmit.current || accountPending) return;
    pendingSubmit.current = false;
    if (!account) onPickAccount();
    else if (placesSet && !off && (save.status === "idle" || save.status === "error")) void send("preview");
    // send and the state it reads are current on the render that runs this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submitRequest, accountPending]);

  async function send(action: "preview" | "save") {
    if (!account || !placesSet) return;
    const plan = save.status === "preview" ? save.plan : null;
    setSave(action === "preview" ? { status: "checking" } : { status: "saving", plan: plan! });
    try {
      const res = await fetch("/api/web-agent/quote/xcelerator", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          accountNo: account.accountNo,
          inputs,
          pickupAddress,
          deliveryAddress,
          pieces,
          pallets,
          callerName,
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | { plan?: XceleratorQuotePlan; saved?: SavedXceleratorQuote; error?: string }
        | null;
      if (res.status === 501) {
        setRefused(true);
        setSave({ status: "idle" });
      } else if (!res.ok) {
        setSave({ status: "error", message: data?.error ?? `Xcelerator error (${res.status})` });
      } else if (action === "preview" && data?.plan) {
        setSave({ status: "preview", plan: data.plan });
      } else if (action === "save" && data?.saved) {
        setSave({ status: "saved", saved: data.saved });
      } else {
        setSave({ status: "error", message: "Xcelerator gave no answer." });
      }
    } catch {
      setSave({ status: "error", message: "Network error. Try again." });
    }
  }

  if (save.status === "saved") {
    const s = save.saved;
    return (
      <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950 dark:text-emerald-300">
        <p className="font-medium">
          Submitted to Xcelerator as quote {s.quoteRef} under {accountLabel(s.account)}, {s.miles} miles.
        </p>
        <p className="mt-1 text-xs">
          No price was sent: Xcelerator rates it from the account&apos;s pricing scheme. To book it, open Order Entry, load
          account {s.account.accountNo} and enter {s.quoteRef} in Quick Ref.
        </p>
        {s.notes.map((note) => (
          <p key={note} className="mt-1 text-xs text-amber-700 dark:text-amber-400">
            {note}
          </p>
        ))}
      </div>
    );
  }

  const plan = save.status === "preview" || save.status === "saving" ? save.plan : null;
  const busy = save.status === "checking" || save.status === "saving";

  return (
    <div ref={sectionRef} className="mt-5 border-t border-zinc-100 pt-4 dark:border-zinc-800">
      <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Submit to Xcelerator</h3>

      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-zinc-600 dark:text-zinc-400">Account:</span>
        {account ? (
          <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">
            {accountLabel(account)}
          </span>
        ) : (
          <span className="text-xs text-zinc-500 dark:text-zinc-400">
            {accountPending ? "Looking up the sender's account…" : "None chosen yet."}
          </span>
        )}
        {!off && (
          <button
            type="button"
            onClick={onPickAccount}
            disabled={busy}
            className="text-xs font-medium text-indigo-600 hover:underline disabled:opacity-50 dark:text-indigo-400"
          >
            {account ? "Change" : "Choose the account"}
          </button>
        )}
      </div>

      {plan && (
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-950">
          <dt className="text-zinc-500 dark:text-zinc-400">Account</dt>
          <dd className="text-zinc-800 dark:text-zinc-200">{accountLabel(plan.account)}</dd>
          <dt className="text-zinc-500 dark:text-zinc-400">Pickup</dt>
          <dd className="text-zinc-800 dark:text-zinc-200">{addressLine(plan.pickup)}</dd>
          <dt className="text-zinc-500 dark:text-zinc-400">Delivery</dt>
          <dd className="text-zinc-800 dark:text-zinc-200">{addressLine(plan.delivery)}</dd>
          <dt className="text-zinc-500 dark:text-zinc-400">Vehicle</dt>
          <dd className="text-zinc-800 dark:text-zinc-200">
            {plan.vehicle} · {plan.service}
            {plan.packages && ` · ${plan.packages}`}
          </dd>
          <dt className="text-zinc-500 dark:text-zinc-400">Miles</dt>
          <dd className="text-zinc-800 dark:text-zinc-200">
            {plan.miles} ({plan.milesFrom === "xcelerator" ? "worked out by Xcelerator" : "from the card, entered by hand"})
          </dd>
          <dt className="text-zinc-500 dark:text-zinc-400">Price</dt>
          <dd className="text-zinc-800 dark:text-zinc-200">
            Not sent. Xcelerator rates the quote from the account&apos;s pricing scheme
            {plan.pricingScheme ? ` ("${plan.pricingScheme}")` : ""}.
          </dd>
          {plan.notes.map((note) => (
            <dd key={note} className="col-span-2 text-amber-700 dark:text-amber-400">
              {note}
            </dd>
          ))}
          {(plan.pickup.street === "" || plan.delivery.street === "") && (
            <dd className="col-span-2 text-amber-700 dark:text-amber-400">
              Google found only the city for a place with no street, so check it in Xcelerator when booking.
            </dd>
          )}
        </dl>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {plan ? (
          <>
            <button
              type="button"
              onClick={() => void send("save")}
              disabled={busy}
              className={`${buttonClass} bg-indigo-600 text-white hover:bg-indigo-500 dark:bg-indigo-500 dark:hover:bg-indigo-400`}
            >
              {save.status === "saving" ? "Submitting…" : "Confirm and submit"}
            </button>
            <button
              type="button"
              onClick={() => setSave({ status: "idle" })}
              disabled={busy}
              className={`${buttonClass} border border-zinc-300 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800`}
            >
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => void send("preview")}
            disabled={!account || !placesSet || busy || off}
            title={
              off
                ? "Not connected to Xcelerator's back office"
                : !placesSet
                  ? "Fill in the pickup and delivery places first"
                  : !account
                    ? "Choose the account first"
                    : undefined
            }
            className={`${buttonClass} bg-indigo-600 text-white hover:bg-indigo-500 dark:bg-indigo-500 dark:hover:bg-indigo-400`}
          >
            {save.status === "checking" ? "Checking with Xcelerator…" : "Submit to Xcelerator"}
          </button>
        )}
        {!plan && !off && (
          <span className="text-xs text-zinc-500 dark:text-zinc-400">
            {!placesSet
              ? "Fill in the pickup and delivery places and recalculate first."
              : !account
                ? "Choose the customer's account at the top of the card. Xcelerator keeps quotes under an account only, so for a new customer pick a prospects account or add the customer under Accounting, Clients first."
                : "You'll see what Xcelerator will store before anything is saved."}
          </span>
        )}
        {plan && (
          <span className="text-xs text-zinc-500 dark:text-zinc-400">Check the details above, then confirm to save the quote.</span>
        )}
      </div>

      {save.status === "error" && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{save.message}</p>}
    </div>
  );
}
