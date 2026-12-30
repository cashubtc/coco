import { normalizeMintUrl } from '../utils.ts';

interface OutstandingRequest {
  id: string;
  state: string;
  mintUrl: string;
  method: string;
  quoteIds: string[];
}

interface QuoteRow {
  mintUrl: string;
  method: string;
  quoteId: string;
}

/**
 * Run inside the schema upgrade, with the reservation column initially empty. A legacy pending
 * plan may already have reached the mint. Leave it and any overlapping requests for recovery.
 * A batch needs a complete, uncontested set of canonical rows before we can assign its ID.
 */
export async function backfillMintQuoteReservations(
  outstanding: OutstandingRequest[],
  exists: (quote: QuoteRow) => Promise<boolean>,
  reserve: (quote: QuoteRow, operationId: string) => Promise<void>,
): Promise<void> {
  const counts = new Map<string, number>();
  const requests = outstanding.map(({ id, state, mintUrl, method, quoteIds }) => ({
    id,
    state,
    quotes: quoteIds.map((quoteId) => {
      const row = { mintUrl: normalizeMintUrl(mintUrl), method, quoteId };
      const key = JSON.stringify([row.mintUrl, quoteId]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { key, row };
    }),
  }));
  for (const { id, state, quotes } of requests) {
    if (state !== 'executing' || quotes.some(({ key }) => counts.get(key) !== 1)) continue;
    let complete = true;
    for (const { row } of quotes) {
      if (!(await exists(row))) {
        complete = false;
        break;
      }
    }
    if (!complete) continue;
    for (const { row } of quotes) await reserve(row, id);
  }
}
