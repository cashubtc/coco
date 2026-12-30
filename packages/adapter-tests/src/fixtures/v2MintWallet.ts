import {
  OutputData,
  bytesToHex,
  createBlindSignature,
  createNewMintKeys,
  pointFromHex,
  serializeMintKeys,
} from '@cashu/cashu-ts';
import type { Repositories, SerializedOutputData } from '@cashu/coco-core/adapter';

const mintUrl = 'https://mint.test';
const unit = 'sat';
const seconds = 1_700_000_000;
const millis = seconds * 1000;

export interface V2MintRow {
  id: string;
  state: string;
  quoteId: string;
  error: string | null;
  outputDataJson: string | null;
}

function fixedQuote(quoteId: string, state: 'UNPAID' | 'PAID' | 'ISSUED') {
  return {
    mintUrl,
    method: 'bolt11',
    quoteId,
    state,
    request: `bolt11-request-${quoteId}`,
    amount: '8',
    unit,
    expiry: seconds + 3600,
    pubkey: null,
    quoteDataJson: '{"amount":"8"}',
    amountPaid: state === 'UNPAID' ? '0' : '8',
    amountIssued: state === 'ISSUED' ? '8' : '0',
    remoteUpdatedAt: null,
    reusable: 0,
    createdAt: millis,
    updatedAt: millis,
  };
}

/**
 * Raw v2.0.1 rows shared by SQL 037 and Dexie 32. Keep these independent of current operation
 * types and writers so an upgrade can still be tested after the old states disappear.
 */
export function v2MintWallet() {
  // Match the in-process test mint's sat keyset. Each request consumes one distinct position.
  const { keysetId, pubKeys, privKeys } = createNewMintKeys(10, new Uint8Array(32).fill(7), {
    unit,
  });
  const keys = serializeMintKeys(pubKeys);
  const seed = new Uint8Array(64).fill(5);
  // The v2 test seed's first NUT-20 key at m/129373'/20'/0'/0'/0.
  const secretKey = '6f309fd01c2d4f14105fb01c6d8058e0c34c4318dd1a275f8e891dca0ddcce81';
  const pubkey = '03512c2c4e52f20ab83618d965094b1718f03a479b89a1c71103f4c97b23771fd0';
  const init = fixedQuote('init-quote', 'UNPAID');
  const unpaid = fixedQuote('unpaid', 'UNPAID');
  const paid = fixedQuote('paid', 'PAID');
  const issued = fixedQuote('already-issued', 'ISSUED');
  const stale = fixedQuote('stale-paid', 'PAID');
  const interrupted = fixedQuote('interrupted', 'PAID');
  const rejected = fixedQuote('rejected', 'PAID');
  const reusable = {
    ...fixedQuote('reusable', 'PAID'),
    method: 'bolt12',
    request: 'bolt12-request-reusable',
    amount: null,
    state: null,
    expiry: null,
    reusable: 1,
    pubkey,
    quoteDataJson: JSON.stringify({ pubkey }),
    amountPaid: '20',
    amountIssued: '8',
    remoteUpdatedAt: seconds,
  };

  const intent = {
    id: 'init',
    mintUrl,
    quoteId: init.quoteId,
    state: 'init',
    createdAt: seconds,
    updatedAt: seconds,
    method: init.method,
    methodDataJson: '{}',
    amount: '8',
    unit,
    error: null,
    terminalFailureJson: null,
    outputDataJson: null,
  };
  let counter = 0;
  const outputs = new Map<string, OutputData>();
  function request(
    id: string,
    quote: ReturnType<typeof fixedQuote> | typeof reusable,
    state: 'pending' | 'executing' | 'finalized' | 'failed' = 'pending',
    error: string | null = null,
  ) {
    const output = OutputData.createSingleDeterministicData(8, seed, counter++, keysetId);
    outputs.set(id, output);
    const keep = [
      {
        blindedMessage: { ...output.blindedMessage, amount: '8' },
        blindingFactor: output.blindingFactor.toString(16),
        secret: bytesToHex(output.secret),
      },
    ];
    return {
      ...intent,
      id,
      quoteId: quote.quoteId,
      method: quote.method,
      state,
      request: quote.request,
      expiry: quote.expiry,
      pubkey: quote.pubkey,
      lastObservedRemoteState: null,
      lastObservedRemoteStateAt: null,
      error,
      terminalFailureJson:
        state === 'failed' ? JSON.stringify({ reason: error, observedAt: millis }) : null,
      outputDataJson: JSON.stringify({ keep, send: [] }),
    };
  }
  const operations = [
    intent,
    request('pending-unpaid', unpaid),
    request('pending-paid', paid),
    request(
      'pending-issued',
      issued,
      'pending',
      `Recovered issued quote ${issued.quoteId} but no proofs could be restored`,
    ),
    request('pending-stale', stale),
    request('finalized', reusable, 'finalized'),
    request('sibling-a', reusable),
    request('sibling-b', reusable),
    request('executing', interrupted, 'executing'),
    request('failed', rejected, 'failed', 'Invalid quote'),
  ] satisfies V2MintRow[];

  // A signed v2 request could return to pending with no error and a stale PAID observation.
  // Only the finalized sibling has a local proof. The other signatures belong to the mint.
  const signed = new Map<string, { id: string; amount: number; C_: string }>();
  function sign(id: string) {
    const { B_ } = outputs.get(id)!.blindedMessage;
    const signature = createBlindSignature(pointFromHex(B_), privKeys['8']!, keysetId);
    signed.set(B_, { id: keysetId, amount: 8, C_: signature.C_.toHex(true) });
  }
  for (const id of ['pending-issued', 'pending-stale', 'finalized']) sign(id);
  const finalized = outputs.get('finalized')!;
  const proof = finalized.toProof(
    {
      ...signed.get(finalized.blindedMessage.B_)!,
      amount: finalized.blindedMessage.amount,
    },
    { id: keysetId, keys },
  );
  const mintInfo = {
    name: 'Test Mint',
    nuts: {
      '4': {
        methods: [
          { method: 'bolt11', unit },
          { method: 'bolt12', unit },
        ],
        disabled: false,
      },
      '5': { methods: [{ method: 'bolt11', unit }], disabled: false },
      '7': { supported: true },
      '9': { supported: true },
      '20': { supported: true },
    },
  };
  const tables = {
    coco_cashu_mints: [
      {
        mintUrl,
        name: mintInfo.name,
        mintInfo: JSON.stringify(mintInfo),
        trusted: true,
        createdAt: seconds,
        updatedAt: seconds,
      },
    ],
    // An older wallet can still have the row from which v2 prepared the unpaid request.
    coco_cashu_mint_quotes: [
      {
        mintUrl,
        quote: unpaid.quoteId,
        state: unpaid.state,
        request: unpaid.request,
        amount: unpaid.amount,
        unit,
        expiry: unpaid.expiry,
        pubkey: unpaid.pubkey,
      },
    ],
    coco_cashu_canonical_mint_quotes: [
      init,
      unpaid,
      paid,
      issued,
      stale,
      interrupted,
      rejected,
      reusable,
    ],
    coco_cashu_mint_operations: operations,
    coco_cashu_counters: [{ mintUrl, keysetId, counter }],
    coco_cashu_keypairs: [
      {
        publicKey: pubkey,
        secretKey,
        purpose: 'nut20_mint_quote',
        derivationIndex: 0,
        createdAt: millis,
      },
    ],
    coco_cashu_proofs: [
      {
        mintUrl,
        id: keysetId,
        unit,
        amount: '8',
        secret: proof.secret,
        C: proof.C,
        state: 'ready',
        createdAt: seconds,
        createdByOperationId: 'finalized',
      },
    ],
    coco_cashu_keysets: [
      {
        mintUrl,
        id: keysetId,
        unit,
        keypairs: JSON.stringify(keys),
        active: 1,
        feePpk: 0,
        updatedAt: seconds,
      },
    ],
  };
  return { tables, seed, signed, sign, check, checkUpgrade };

  async function checkUpgrade(
    repo: Repositories,
    expect: (value: unknown) => { toEqual(expected: unknown): void },
  ) {
    const archived = await repo.mintOperationRepository.listArchivedOutputs();
    expect(archived.map((row) => row.id).sort()).toEqual(['sibling-a', 'sibling-b']);
    for (const quote of tables.coco_cashu_canonical_mint_quotes) {
      const stored = await repo.mintQuoteRepository.getMintQuoteById(quote);
      if (!stored) throw new Error('Missing canonical quote after upgrade');
      expect('usedByOperationId' in stored).toEqual(false);
      expect(await repo.mintQuoteRepository.getMintQuoteReservation(stored)).toEqual(
        quote.reusable
          ? null
          : (operations.find(
              (row) =>
                row.quoteId === quote.quoteId &&
                (row.state === 'pending' || row.state === 'executing'),
            )?.id ?? null),
      );
    }
    for (const row of operations) {
      if (!row.outputDataJson) continue;
      const operation = await repo.mintOperationRepository.getById(row.id);
      if (row.id === 'sibling-a' || row.id === 'sibling-b') {
        expect(operation).toEqual(null);
        expect(archived.find((entry) => entry.id === row.id)).toEqual({
          id: row.id,
          mintUrl,
          unit,
          quoteIds: ['reusable'],
          outputData: JSON.parse(row.outputDataJson),
        });
        continue;
      }
      if (!operation || operation.state === 'init') throw new Error('Lost original mint plan');
      expect(operation.state).toEqual(row.state);
      expect(operation.outputData).toEqual(JSON.parse(row.outputDataJson));
    }
    await checkMaterial(repo, expect);
    // A failed proof import must roll the archive deletion back as well.
    const rollback = new Error('abort import');
    try {
      await repo.withTransaction(async (tx) => {
        expect(await tx.mintOperationRepository.deleteArchivedOutputs('sibling-a')).toEqual(true);
        expect(await tx.mintOperationRepository.deleteArchivedOutputs('sibling-a')).toEqual(false);
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
    expect((await repo.mintOperationRepository.listArchivedOutputs()).length).toEqual(2);
  }

  async function check(
    rows: V2MintRow[],
    repo: Repositories,
    expect: (value: unknown) => { toEqual(expected: unknown): void },
  ) {
    // Read the old states raw so the fixture outlives support for decoding init and pending.
    const requests = new Map(rows.map((row) => [row.id, row]));
    expect(requests.get('init')?.state).toEqual('init');
    expect(requests.get('init')?.outputDataJson).toEqual(null);
    const pending: Record<string, { quote: string; paid: string; issued: string }> = {};
    const signedIds = [];
    const secrets = new Set<string>();
    for (const row of rows) {
      if (row.state === 'init') continue;
      if (!row.outputDataJson) throw new Error(`Missing v2 outputs for ${row.id}`);
      const { keep }: SerializedOutputData = JSON.parse(row.outputDataJson);
      const [output] = keep;
      if (!output) throw new Error(`Empty v2 request ${row.id}`);
      secrets.add(output.secret);
      if (signed.has(output.blindedMessage.B_)) signedIds.push(row.id);
      const quote = await repo.mintQuoteRepository.getMintQuoteById({
        mintUrl,
        quoteId: row.quoteId,
      });
      if (!quote) throw new Error(`Missing v2 quote for ${row.id}`);
      if (row.state === 'pending') {
        pending[row.id] = {
          quote: quote.quoteId,
          paid: quote.amountPaid.toString(),
          issued: quote.amountIssued.toString(),
        };
      }
    }
    expect(pending).toEqual({
      'pending-unpaid': { quote: 'unpaid', paid: '0', issued: '0' },
      'pending-paid': { quote: 'paid', paid: '8', issued: '0' },
      'pending-issued': { quote: 'already-issued', paid: '8', issued: '8' },
      'pending-stale': { quote: 'stale-paid', paid: '8', issued: '0' },
      'sibling-a': { quote: 'reusable', paid: '20', issued: '8' },
      'sibling-b': { quote: 'reusable', paid: '20', issued: '8' },
    });
    expect(requests.get('pending-stale')?.error).toEqual(null);
    expect(signedIds.sort()).toEqual(['finalized', 'pending-issued', 'pending-stale']);
    const executing = await repo.mintOperationRepository.getById('executing');
    if (executing?.state !== 'executing') throw new Error('Missing interrupted v2 request');
    expect(executing.outputData.keep[0]?.blindedMessage.B_).toEqual(
      outputs.get('executing')!.blindedMessage.B_,
    );
    expect(requests.get('failed')?.state).toEqual('failed');
    expect(requests.get('finalized')?.state).toEqual('finalized');
    expect(secrets.size).toEqual(9);
    await checkMaterial(repo, expect);
  }

  async function checkMaterial(
    repo: Repositories,
    expect: (value: unknown) => { toEqual(expected: unknown): void },
  ) {
    expect(await repo.mintRepository.isTrustedMint(mintUrl)).toEqual(true);
    const legacy = await repo.legacyMintQuoteRepository.getPendingLegacyMintQuotes(mintUrl);
    expect(legacy.map((quote) => quote.quoteId)).toEqual(['unpaid']);
    const key = await repo.keyRingRepository.getPersistedKeyPair(pubkey, 'nut20_mint_quote');
    expect(key?.publicKeyHex).toEqual(reusable.pubkey);
    expect(await repo.counterRepository.getCounter(mintUrl, keysetId)).toEqual({
      mintUrl,
      keysetId,
      counter: 9,
    });
  }
}

/** Raw rows at SQL 047 / Dexie 37. Only the complete, disjoint batch can be backfilled. */
export function overlappingMintRequests() {
  const groups = [
    ['alone', ['a', 'b']],
    ['left', ['c', 'd']],
    ['right', ['d', 'e']],
    ['mixed', ['f', 'g']],
    ['missing', ['h', 'absent']],
  ] as const;
  const quotes = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => ({
    ...fixedQuote(id, 'PAID'),
    method: 'onchain',
    reusable: 1,
    state: null,
    amount: null,
  }));
  const mint = {
    mintUrl,
    method: 'onchain',
    unit,
    state: 'executing',
    createdAt: seconds,
    updatedAt: seconds,
    outputDataJson: JSON.stringify({ keep: [], send: [] }),
  };
  const tables = {
    coco_cashu_canonical_mint_quotes: quotes,
    coco_cashu_mint_operations: [
      {
        ...mint,
        id: 'single',
        quoteId: 'g',
        amount: '8',
        methodDataJson: '{}',
        request: 'request',
      },
    ],
    coco_cashu_batch_mint_operations: groups.map(([id]) => ({ ...mint, id })),
    coco_cashu_batch_mint_members: groups.flatMap(([operationId, ids]) =>
      ids.map((quoteId, ordinal) => ({
        operationId,
        ordinal,
        mintUrl,
        quoteId,
        request: 'request',
        amount: '8',
      })),
    ),
  };
  async function check(
    repo: Repositories,
    expect: (value: unknown) => { toEqual(expected: unknown): void },
  ) {
    const archive = await repo.mintOperationRepository.listArchivedOutputs();
    expect(archive.map(({ id, quoteIds }) => [id, ...quoteIds]).sort()).toEqual([
      ['left', 'c', 'd'],
      ['mixed', 'f', 'g'],
      ['right', 'd', 'e'],
      ['single', 'g'],
    ]);
    expect(await repo.mintOperationRepository.getById('single')).toEqual(null);
    const active = await repo.batchMint.operationRepository.listInFlight();
    expect(active.map((op) => op.id).sort()).toEqual(['alone', 'missing']);
    for (const { quoteId } of quotes) {
      const owner = await repo.mintQuoteRepository.getMintQuoteReservation({
        mintUrl,
        method: 'onchain',
        quoteId,
      });
      expect(owner).toEqual(quoteId === 'a' || quoteId === 'b' ? 'alone' : null);
    }
  }
  return { tables, check };
}
