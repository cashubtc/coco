import { normalizeMintUrl } from '../utils.ts';
import type { ArchivedMintOutputs } from './index.ts';

/** Common projection of standalone and batch rows during the offline reservation upgrade. */
export interface LegacyMintRequest {
  id: string;
  state: string;
  mintUrl: string;
  method: string;
  quoteId?: string | null;
  unit?: string | null;
  outputDataJson?: string | null;
}

type QuoteKey = [mintUrl: string, method: string, quoteId: string];

/** Run once inside the storage upgrade. An overlapping batch has one indivisible output set. */
export async function migrateMintQuoteReservations(
  singles: LegacyMintRequest[],
  batches: LegacyMintRequest[],
  storage: {
    members(id: string): Promise<string[]>;
    isSwapChild(id: string): Promise<boolean>;
    /** Missing quote, free quote and reserved quote return undefined, null and the owner ID. */
    owner(key: QuoteKey): Promise<string | null | undefined>;
    setOwner(key: QuoteKey, id: string | null): Promise<void>;
    markExecuting(id: string): Promise<void>;
    archive(outputs: ArchivedMintOutputs, batch: boolean): Promise<void>;
  },
): Promise<void> {
  const requests: { row: LegacyMintRequest; keys: QuoteKey[]; batch: boolean }[] = [];
  const first = new Map<string, LegacyMintRequest>();
  const conflicts = new Set<LegacyMintRequest>();
  function collect(row: LegacyMintRequest, quoteIds: string[], batch: boolean) {
    const mintUrl = normalizeMintUrl(row.mintUrl);
    const keys = quoteIds.map((id): QuoteKey => [mintUrl, row.method, id]);
    requests.push({ row, keys, batch });
    for (const id of quoteIds) {
      const key = JSON.stringify([mintUrl, id]);
      const prior = first.get(key);
      if (prior) conflicts.add(prior).add(row);
      else first.set(key, row);
    }
  }
  for (const row of singles) if (row.quoteId) collect(row, [row.quoteId], false);
  for (const row of batches) collect(row, await storage.members(row.id), true);

  // Remove every conflict before reserving survivors, including a swap's pinned BOLT11 child.
  for (const { row, keys, batch } of requests) {
    if (!conflicts.has(row)) continue;
    if (!batch && row.method === 'bolt11' && (await storage.isSwapChild(row.id))) {
      conflicts.delete(row);
      continue;
    }
    if (!row.unit || !row.outputDataJson)
      throw new Error('Missing archived Mint Operation outputs');
    await storage.archive(
      {
        id: row.id,
        mintUrl: normalizeMintUrl(row.mintUrl),
        unit: row.unit,
        quoteIds: keys.map(([, , id]) => id),
        outputData: JSON.parse(row.outputDataJson),
      },
      batch,
    );
    for (const key of keys)
      if ((await storage.owner(key)) === row.id) await storage.setOwner(key, null);
  }

  for (const { row, keys } of requests) {
    if (conflicts.has(row)) continue;
    const owners = [];
    for (const key of keys) owners.push(await storage.owner(key));
    if (owners.some((owner) => owner === undefined || (owner !== null && owner !== row.id)))
      continue;
    // v2 could put a submitted draw back in pending. Executing recovery checks Restore even
    // at zero balance. A request already reserved as pending has never been submitted.
    if (row.state === 'pending' && row.method !== 'bolt11' && owners[0] === null)
      await storage.markExecuting(row.id);
    for (const key of keys) await storage.setOwner(key, row.id);
  }
}
