import { normalizeMintUrl } from '../utils.ts';
import type { ArchivedMintOutputs } from './index.ts';

/** Common projection of standalone and batch rows during the offline Restore archive upgrade. */
export interface LegacyMintRequest {
  id: string;
  state: string;
  mintUrl: string;
  method: string;
  quoteId?: string | null;
  unit?: string | null;
  outputDataJson?: string | null;
}

/** Run once inside the storage upgrade. An overlapping batch has one indivisible output set. */
export async function migrateLegacyMintRequests(
  singles: LegacyMintRequest[],
  batches: LegacyMintRequest[],
  storage: {
    members(id: string): Promise<string[]>;
    isSwapChild(id: string): Promise<boolean>;
    markExecuting(id: string): Promise<void>;
    archive(outputs: ArchivedMintOutputs, batch: boolean): Promise<void>;
  },
): Promise<void> {
  const requests: { row: LegacyMintRequest; quoteIds: string[]; batch: boolean }[] = [];
  const first = new Map<string, LegacyMintRequest>();
  const conflicts = new Set<LegacyMintRequest>();
  function collect(row: LegacyMintRequest, quoteIds: string[], batch: boolean) {
    const mintUrl = normalizeMintUrl(row.mintUrl);
    requests.push({ row, quoteIds, batch });
    for (const id of quoteIds) {
      const key = JSON.stringify([mintUrl, id]);
      const prior = first.get(key);
      if (prior) conflicts.add(prior).add(row);
      else first.set(key, row);
    }
  }
  for (const row of singles) if (row.quoteId) collect(row, [row.quoteId], false);
  for (const row of batches) collect(row, await storage.members(row.id), true);

  // Classify all requests before removing any, so an overlap retires the entire batch.
  for (const { row, quoteIds, batch } of requests) {
    if (!conflicts.has(row)) {
      // v2 could put a submitted draw back in pending. Restore its exact outputs even at zero balance.
      if (row.state === 'pending' && row.method !== 'bolt11') await storage.markExecuting(row.id);
      continue;
    }
    if (!batch && row.method === 'bolt11' && (await storage.isSwapChild(row.id))) continue;
    if (!row.unit || !row.outputDataJson)
      throw new Error('Missing archived Mint Operation outputs');
    await storage.archive(
      {
        id: row.id,
        mintUrl: normalizeMintUrl(row.mintUrl),
        unit: row.unit,
        quoteIds,
        outputData: JSON.parse(row.outputDataJson),
      },
      batch,
    );
  }
}
