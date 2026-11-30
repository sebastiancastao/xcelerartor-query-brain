// Prices a quote the way every route does it: when the inputs name an
// Xcelerator account, that account's own extras list is read here on the
// server (prices never come from the page) and prices the extras it has.
// Server-only: the list is read through the back-office login.

import { QuoteEngineError, calculateQuote } from "./quote-engine";
import type { QuoteInputs, QuoteResult } from "./quote-types";
import { customerExtrasFor, isXceleratorQuoteConfigured } from "./xcelerator-quote";

/**
 * The quote for `inputs`. When the account's list can't be read, a quote
 * for the card (`strict` off) falls back to the rate sheet with a warning; a
 * quote about to be saved in Xcelerator (`strict`) is refused instead, so a
 * different price is never saved than the card showed.
 */
export async function priceQuote(inputs: QuoteInputs, { strict = false }: { strict?: boolean } = {}): Promise<QuoteResult> {
  if (!inputs.accountNo) return calculateQuote(inputs);
  let problem: string;
  if (!isXceleratorQuoteConfigured()) {
    problem = "Xcelerator's back office isn't connected";
  } else {
    try {
      const list = await customerExtrasFor(inputs.accountNo);
      if (list) return calculateQuote(inputs, list);
      problem = `Xcelerator didn't load account ${inputs.accountNo}`;
    } catch (err) {
      console.error(`Reading ${inputs.accountNo}'s extras list failed:`, err);
      problem = "Xcelerator didn't answer";
    }
  }
  if (strict) {
    throw new QuoteEngineError(
      502,
      `Couldn't read ${inputs.accountNo}'s extras list from Xcelerator (${problem}), so the quote wasn't saved. Try again.`,
    );
  }
  const quote = calculateQuote({ ...inputs, accountNo: null, customerExtras: [] });
  return {
    ...quote,
    warnings: [
      ...quote.warnings,
      `Couldn't read ${inputs.accountNo}'s own extras list from Xcelerator (${problem}), so the extras are priced on the ATL rate sheet${inputs.customerExtras.length ? " and the extras picked from its list are left out" : ""}.`,
    ],
  };
}
