import { NextResponse } from "next/server";
import type { QuoteCustomerLookup } from "@/lib/customer-extras";
import {
  XceleratorQuoteError,
  accountByNumber,
  customerExtrasFor,
  isXceleratorQuoteConfigured,
  suggestXceleratorAccount,
  type XceleratorAccount,
} from "@/lib/xcelerator-quote";

export const maxDuration = 30;

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

async function listFor(account: XceleratorAccount): Promise<Pick<QuoteCustomerLookup, "list" | "reason">> {
  try {
    const list = await customerExtrasFor(account.accountNo);
    return list
      ? { list, reason: null }
      : { list: null, reason: `Xcelerator didn't load account ${account.accountNo}` };
  } catch (err) {
    console.error(`Reading ${account.accountNo}'s extras list failed:`, err);
    return { list: null, reason: "Couldn't read its extras list from Xcelerator" };
  }
}

// The quote card's customer: with `accountNo`, that account and its extras
// list; otherwise the sender's account when the email address points at one
// (else likely accounts to pick from), with its list. Read-only (reading an
// account's list reserves and releases an order number, as Order Entry does
// when an account is picked; it is kept for an hour).
export async function POST(request: Request) {
  if (!isXceleratorQuoteConfigured()) {
    return NextResponse.json({ error: "Xcelerator's back office isn't connected." }, { status: 501 });
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  try {
    const accountNo = text(body?.accountNo, 20);
    if (accountNo) {
      const account = await accountByNumber(accountNo);
      return NextResponse.json({ account, candidates: [], ...(await listFor(account)) } satisfies QuoteCustomerLookup);
    }
    const { account, candidates } = await suggestXceleratorAccount(text(body?.senderEmail, 200), [
      text(body?.pickupAddress, 300) || null,
      text(body?.deliveryAddress, 300) || null,
    ]);
    if (!account) {
      return NextResponse.json({ account: null, candidates, list: null, reason: null } satisfies QuoteCustomerLookup);
    }
    return NextResponse.json({ account, candidates, ...(await listFor(account)) } satisfies QuoteCustomerLookup);
  } catch (err) {
    if (err instanceof XceleratorQuoteError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    console.error("Quote customer lookup failed:", err);
    return NextResponse.json({ error: "Xcelerator didn't answer." }, { status: 502 });
  }
}
