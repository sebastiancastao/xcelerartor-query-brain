// Prices a quote the way every route does it: when the inputs name an
// Xcelerator account, that account's own rates are read here on the server
// (prices never come from the page): its extras list prices the extras it
// has, and Xcelerator rates the one-way base from the account's pricing
// scheme. Server-only: both are read through the back-office login.
//
// This price is for the card and the reply only; quotes saved in Xcelerator
// carry no price (see xcelerator-quote.ts).

import { calculateQuote } from "./quote-engine";
import type { QuoteInputs, QuoteResult, XceleratorBaseRate } from "./quote-types";
import type { CustomerExtrasList } from "./customer-extras";
import { customerExtrasFor, isXceleratorQuoteConfigured, xceleratorBaseRate } from "./xcelerator-quote";

/**
 * The quote for `inputs`. When the account's rates can't be read, it falls
 * back to the rate sheet with a warning. A base rate that doesn't apply (no
 * matching vehicle, a zone-priced account) is no failure: the sheet's base
 * is used.
 */
export async function priceQuote(inputs: QuoteInputs): Promise<QuoteResult> {
  const accountNo = inputs.accountNo;
  if (!accountNo) return calculateQuote(inputs);
  if (!isXceleratorQuoteConfigured()) return fallBack(inputs, "Xcelerator's back office isn't connected");

  let list: CustomerExtrasList | null;
  try {
    list = await customerExtrasFor(accountNo);
  } catch (err) {
    console.error(`Reading ${accountNo}'s extras list failed:`, err);
    return fallBack(inputs, "Xcelerator didn't answer");
  }
  if (!list) return fallBack(inputs, `Xcelerator didn't load account ${accountNo}`);

  let base: XceleratorBaseRate | null = null;
  const warnings: string[] = [];
  try {
    base = await xceleratorBaseRate(accountNo, inputs.vehicleClass, inputs.miles, inputs.pickupStart);
  } catch (err) {
    console.error(`Rating ${accountNo}'s base in Xcelerator failed:`, err);
    warnings.push(`Couldn't get ${accountNo}'s base rate from Xcelerator, so the base uses the ATL rate sheet.`);
  }
  const quote = calculateQuote(inputs, list, base);
  return warnings.length ? { ...quote, warnings: [...quote.warnings, ...warnings] } : quote;
}

function fallBack(inputs: QuoteInputs, problem: string): QuoteResult {
  const quote = calculateQuote({ ...inputs, accountNo: null, customerExtras: [] });
  return {
    ...quote,
    warnings: [
      ...quote.warnings,
      `Couldn't read ${inputs.accountNo}'s own rates from Xcelerator (${problem}), so the quote uses the ATL rate sheet${inputs.customerExtras.length ? " and the extras picked from its list are left out" : ""}.`,
    ],
  };
}
