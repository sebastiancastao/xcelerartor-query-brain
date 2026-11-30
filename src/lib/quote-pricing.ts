// Prices a quote the way every route does it: when the inputs name an
// Xcelerator account, that account's own rates are read here on the server
// (prices never come from the page): its extras list prices the extras it
// has, and Xcelerator rates the one-way base from the account's pricing
// scheme. Server-only: both are read through the back-office login.

import { QuoteEngineError, calculateQuote } from "./quote-engine";
import type { QuoteInputs, QuoteResult, XceleratorBaseRate } from "./quote-types";
import type { CustomerExtrasList } from "./customer-extras";
import { customerExtrasFor, isXceleratorQuoteConfigured, xceleratorBaseRate } from "./xcelerator-quote";

/**
 * The quote for `inputs`. When the account's rates can't be read, a quote
 * for the card (`strict` off) falls back to the rate sheet with a warning; a
 * quote about to be saved in Xcelerator (`strict`) is refused instead, so a
 * different price is never saved than the card showed. A base rate that
 * doesn't apply (no matching vehicle, a zone-priced account) is no failure:
 * the sheet's base is used both times.
 */
export async function priceQuote(inputs: QuoteInputs, { strict = false }: { strict?: boolean } = {}): Promise<QuoteResult> {
  const accountNo = inputs.accountNo;
  if (!accountNo) return calculateQuote(inputs);
  if (!isXceleratorQuoteConfigured()) return refuseOrFallBack(inputs, strict, "Xcelerator's back office isn't connected");

  let list: CustomerExtrasList | null;
  try {
    list = await customerExtrasFor(accountNo);
  } catch (err) {
    console.error(`Reading ${accountNo}'s extras list failed:`, err);
    return refuseOrFallBack(inputs, strict, "Xcelerator didn't answer");
  }
  if (!list) return refuseOrFallBack(inputs, strict, `Xcelerator didn't load account ${accountNo}`);

  let base: XceleratorBaseRate | null = null;
  const warnings: string[] = [];
  try {
    base = await xceleratorBaseRate(accountNo, inputs.vehicleClass, inputs.miles, inputs.pickupStart);
  } catch (err) {
    console.error(`Rating ${accountNo}'s base in Xcelerator failed:`, err);
    if (strict) {
      throw new QuoteEngineError(502, `Couldn't get ${accountNo}'s base rate from Xcelerator, so the quote wasn't saved. Try again.`);
    }
    warnings.push(`Couldn't get ${accountNo}'s base rate from Xcelerator, so the base uses the ATL rate sheet.`);
  }
  const quote = calculateQuote(inputs, list, base);
  return warnings.length ? { ...quote, warnings: [...quote.warnings, ...warnings] } : quote;
}

function refuseOrFallBack(inputs: QuoteInputs, strict: boolean, problem: string): QuoteResult {
  if (strict) {
    throw new QuoteEngineError(
      502,
      `Couldn't read ${inputs.accountNo}'s rates from Xcelerator (${problem}), so the quote wasn't saved. Try again.`,
    );
  }
  const quote = calculateQuote({ ...inputs, accountNo: null, customerExtras: [] });
  return {
    ...quote,
    warnings: [
      ...quote.warnings,
      `Couldn't read ${inputs.accountNo}'s own rates from Xcelerator (${problem}), so the quote uses the ATL rate sheet${inputs.customerExtras.length ? " and the extras picked from its list are left out" : ""}.`,
    ],
  };
}
