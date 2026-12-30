import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import {
  getEncodedToken,
  hasP2PKSignedProof,
  Wallet,
  type Proof,
  type Token,
} from '@cashu/cashu-ts';
import { v3Id, v3Keys, v3Proofs, v3Signature } from '../../../adapter-tests/src/fixtures/v3.ts';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { MintRequestFn } from '../../infra/MintRequestProvider.ts';
import { MintOperationError, ReceiveOperationConflictError } from '../../models/Error.ts';
import {
  RepositoryTransactionConflictError,
  type Repositories,
  type RepositoryTransactionScope,
} from '../../repositories';
import {
  ODD_Y_CANONICAL_PUBLIC_KEY as publicKeyHex,
  ODD_Y_SECRET_KEY as secretKey,
} from '../fixtures/P2pkKeys.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';
import {
  ReceiveTestRepositories,
  receiveMint,
  receiveToken,
  seedReceiveMint,
} from '../fixtures/ReceiveEnvironment.ts';
import { v3ReceiveSession } from '../fixtures/V3Receive.ts';

const { bearer, receiver, receiverTree, disclosed, script } = v3Proofs();
const v3 = {
  mintUrl: receiveMint,
  id: v3Id,
  unit: 'sat',
  active: true,
  feePpk: 0,
  keypairs: v3Keys.keys,
};
const token = (...proofs: Proof[]): Token => ({ mint: receiveMint, unit: 'sat', proofs });
const seed = async () => new Uint8Array(64).fill(1);
const noSeed = async (): Promise<Uint8Array> => {
  throw new Error('Seed unavailable');
};

async function setup(repo: Repositories = new ReceiveTestRepositories()) {
  await repo.init();
  await seedReceiveMint(repo);
  await repo.keysetRepository.addKeyset(v3);
  const swaps: Record<string, unknown>[] = [];
  const committed: unknown[] = [];
  const mint = { loseRequest: false, state: 'PENDING' };
  const request: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
    const body = parseRequestBody(options.requestBody)!;
    if (options.endpoint.endsWith('/checkstate'))
      return { states: (body.Ys as string[]).map((Y) => ({ Y, state: mint.state })) } as T;
    if (!options.endpoint.endsWith('/swap')) throw new Error('Unexpected request');
    if (repo instanceof ReceiveTestRepositories)
      committed.push(await repo.receiveOperationRepository.getById('receive'));
    swaps.push(body);
    if (mint.loseRequest) throw new Error('connection lost');
    return { signatures: (body.outputs as { B_: string }[]).map((o) => v3Signature(o.B_)) } as T;
  };
  return {
    ...v3ReceiveSession(repo, receiveMint, request, seed),
    repo,
    swaps,
    committed,
    mint,
    request,
  };
}

it('retains the bearer key locally and sends only the committed witness', async () => {
  const { repo, prepare, api, eventBus, swaps, committed } = await setup();
  const events: unknown[] = [];
  for (const name of ['receive-op:prepared', 'receive-op:finalized', 'proofs:saved'] as const)
    eventBus.on(name, (event) => {
      events.push(event);
    });
  const proof = {
    ...bearer,
    spend_info: { ...bearer.spend_info },
    witness: 'discard',
    secretKey: 'private metadata',
  };
  const prepared = await prepare(token(proof));
  proof.spend_info.k = 'changed';
  const saved = await repo.receiveOperationRepository.getById(prepared.id);
  if (saved?.state !== 'prepared') throw new Error('not prepared');
  expect(saved.inputProofs[0]?.spend_info).toEqual(bearer.spend_info);
  expect(saved.inputProofs[0]?.witness).toBeUndefined();
  const [output] = saved.outputData.keep;
  expect(prepared).toEqual(saved);
  expect(await api.get(prepared.id)).toEqual(saved);
  expect(await api.listPrepared()).toEqual([saved]);
  const finalized = await api.execute(prepared);
  expect(committed).toMatchObject([
    { state: 'executing', inputProofs: [{ witness: expect.any(String) }] },
  ]);
  const witness = (swaps[0]?.inputs as Proof[])[0]!.witness;
  expect(committed).toMatchObject([{ inputProofs: [{ witness }] }]);
  expect(swaps).toHaveLength(1);
  expect(Object.keys((swaps[0]!.inputs as Proof[])[0]!).sort()).toEqual([
    'C',
    'amount',
    'id',
    'secret',
    'witness',
  ]);
  expect(events).toMatchObject([
    { operation: saved },
    { proofs: [{ spend_info: output!.spendInfo }] },
    { operation: finalized },
  ]);
  expect(finalized.outputData).toEqual(saved.outputData);
  const wire = JSON.stringify(swaps);
  expect(wire).not.toMatch(/spend_info|spendInfo|discard|private metadata/);
  expect(wire).not.toContain(bearer.spend_info.k);
  expect(wire).not.toContain(output!.spendInfo!.k!);
  expect(wire).not.toContain(output!.blindingFactor);
  expect((await repo.proofRepository.getAvailableProofs(receiveMint))[0]?.spend_info).toEqual(
    output!.spendInfo,
  );
});

async function prepareMixedSwap() {
  const { repo, prepare, request, swaps } = await setup();
  await repo.keyRingRepository.setPersistedKeyPair({ publicKeyHex, secretKey, purpose: 'p2pk' });
  const locked = receiveToken(4, JSON.stringify(['P2PK', { nonce: 'one', data: publicKeyHex }]))
    .proofs[0]!;
  const ordinary = receiveToken(4, 'last').proofs[0]!;
  const prepared = await prepare(token(locked, bearer, ordinary));
  expect(hasP2PKSignedProof(publicKeyHex, prepared.inputProofs[0]!)).toBe(true);
  await repo.keyRingRepository.deletePersistedKeyPair(publicKeyHex, 'p2pk');
  return { repo, prepared, request, swaps, locked, ordinary };
}

it('restores mixed inputs including the bearer key and legacy witness on definitive rejection', async () => {
  const { repo, prepared } = await prepareMixedSwap();
  const reject: MintRequestFn = async () => {
    throw new MintOperationError(12002, 'Keyset rotated');
  };
  const { api } = v3ReceiveSession(repo, receiveMint, reject, noSeed);
  await expect(api.execute(prepared.id)).rejects.toMatchObject({ code: 12002 });
  const failed = await api.get(prepared.id);
  expect(failed?.state).toBe('rolled_back');
  expect(failed?.inputProofs).toEqual(prepared.inputProofs);
});

it('preserves legacy P2PK and ordinary inputs around a v3 input in a mixed Swap', async () => {
  const { repo, prepared, request, swaps, locked, ordinary } = await prepareMixedSwap();
  const restart = v3ReceiveSession(repo, receiveMint, request, noSeed);
  await restart.api.execute(prepared.id);
  const inputs = swaps[0]!.inputs as Proof[];
  expect(inputs.map((p) => p.secret)).toEqual([locked.secret, bearer.secret, ordinary.secret]);
  expect(inputs[0]?.witness).toBe(prepared.inputProofs[0]?.witness);
  expect(inputs[1]?.witness).toBeTruthy();
  expect(inputs[2]?.witness).toBeUndefined();
});

it('never signs an executing request missing its v3 authorization during recovery', async () => {
  const { api, repo, prepare, swaps, mint } = await setup();
  const prepared = await prepare(token(bearer));
  const saved = await repo.receiveOperationRepository.getById(prepared.id);
  if (saved?.state !== 'prepared') throw new Error('not prepared');
  await repo.receiveOperationRepository.update({ ...saved, state: 'executing' });
  mint.state = 'UNSPENT';
  await api.recovery.run();
  expect(swaps).toHaveLength(0);
  expect((await api.get(saved.id))?.state).toBe('executing');
  expect(await api.listInFlight()).toMatchObject([{ inputProofs: saved.inputProofs }]);
});

it('resumes before signing, then replays the exact committed Swap after SQLite restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'receive-v3-'));
  const path = join(dir, 'wallet.sqlite');
  let database = new Database(path);
  const open = () => new SqlStorageRepositories({ database: new SqliteDb({ database }) });
  try {
    let repo = open();
    const env = await setup(repo);
    const prepared = await env.prepare(getEncodedToken(token(bearer)));
    const counter = await repo.counterRepository.getCounter(receiveMint, v3Id);
    async function restart() {
      database.close();
      database = new Database(path);
      repo = open();
      await repo.init();
      return v3ReceiveSession(repo, receiveMint, env.request, noSeed).api;
    }
    const api = await restart();
    database.exec(
      "CREATE TRIGGER interrupt BEFORE UPDATE ON coco_cashu_receive_operations WHEN NEW.state='executing' BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
    );
    await expect(api.execute(prepared.id)).rejects.toThrow('interrupted');
    expect(env.swaps).toHaveLength(0);
    expect(await repo.receiveOperationRepository.getById(prepared.id)).toMatchObject({
      state: 'prepared',
      inputProofs: [{ spend_info: bearer.spend_info }],
    });
    database.exec('DROP TRIGGER interrupt');
    env.mint.loseRequest = true;
    await expect(api.execute(prepared.id)).rejects.toThrow('connection lost');
    const saved = await repo.receiveOperationRepository.getById(prepared.id);
    expect(saved?.state).toBe('executing');
    expect(saved?.inputProofs[0]?.witness).toBeTruthy();
    expect(saved?.inputProofs[0]?.spend_info).toEqual(bearer.spend_info);
    expect(env.swaps).toHaveLength(1);
    expect(await repo.proofRepository.getAvailableProofs(receiveMint)).toHaveLength(0);
    env.mint.state = 'UNSPENT';
    env.mint.loseRequest = false;
    const retry = await restart();
    await retry.recovery.run();
    await retry.recovery.run();
    expect((await retry.get(prepared.id))?.state).toBe('finalized');
    expect(env.swaps).toHaveLength(2);
    expect(JSON.stringify(env.swaps[1])).toBe(JSON.stringify(env.swaps[0]));
    expect(await repo.counterRepository.getCounter(receiveMint, v3Id)).toEqual(counter);
    expect(await repo.proofRepository.getAvailableProofs(receiveMint)).toHaveLength(1);
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// NUT-10 refund vector. The internal key is Carol's test scalar 3 plus slot0_r.
// Even disclosing that scalar leaves Alice a competing spend path.
// https://github.com/cashubtc/nuts/blob/91c7cde16c5dbd16b5aff9251be5b5924f8838c3/tests/10-tests.md
const competing = {
  ...disclosed,
  spend_info: {
    ...disclosed.spend_info,
    k: '7dfb649b0edda814f7cf0feb889e5657eb2083a528aa60a3a943fe0cea066184',
  },
};
const legacy = receiveToken(1).proofs[0]!;
const invalid = {
  pairing: token({ ...bearer, C: receiver.C }),
  'missing authority': token({ ...bearer, spend_info: undefined }),
  'wrong key': token({ ...bearer, spend_info: { k: '01'.repeat(32) } }),
  'wrong internal key': token({
    ...bearer,
    spend_info: { ...bearer.spend_info, K: receiver.secret },
  }),
  'conflicting key sources': token({
    ...bearer,
    spend_info: { ...bearer.spend_info, ...receiver.spend_info },
  }),
  'receiver key': token(receiver),
  'receiver tree': token(receiverTree),
  disclosure: token(disclosed),
  'script only': token(script),
  'competing refund path': token(competing),
  'duplicate proof': token(bearer, bearer),
  'same secret in another keyset': token(bearer, { ...legacy, secret: bearer.secret }),
  'bad legacy DLEQ': token(bearer, {
    ...legacy,
    dleq: { s: '00'.repeat(32), e: '00'.repeat(32), r: '01'.repeat(32) },
  }),
  'duplicate lock fields': token(bearer, {
    ...legacy,
    secret:
      '["P2PK",{"nonce":"a","data":"' +
      bearer.secret +
      '","tags":[["sigflag","SIG_ALL"]],"tags":[["locktime","1"]]}]',
  }),
  SIG_ALL: token(bearer, {
    ...legacy,
    secret: JSON.stringify([
      'P2PK',
      { nonce: 'a', data: bearer.secret, tags: [['sigflag', 'SIG_ALL']] },
    ]),
  }),
};

it.each(Object.entries(invalid))(
  'rejects %s before allocation for object and encoded tokens',
  async (_, value) => {
    const { prepare, repo, swaps } = await setup();
    for (const input of [value, getEncodedToken(value)])
      await expect(prepare(input)).rejects.toThrow();
    expect(await repo.counterRepository.getCounter(receiveMint, v3Id)).toBeNull();
    expect(await repo.receiveOperationRepository.getByState('prepared')).toHaveLength(0);
    expect(swaps).toHaveLength(0);
  },
);

it('recognizes the competing refund even with a spendable bearer key', () => {
  expect(new Wallet(receiveMint).spendOptions([competing])).toMatchObject([
    { keyPath: true, keyPathHeldBy: 'bearer', othersCanSpendAt: 1755561600 },
  ]);
});

it('rejects duplicate JSON and CBOR spending fields before allocation', async () => {
  const { prepare, repo } = await setup();
  const json = JSON.stringify({
    token: [{ mint: receiveMint, proofs: [bearer] }],
    unit: 'sat',
  }).replace('"k":', '"k":"00","k":');
  const bytes = Buffer.from(getEncodedToken(token(bearer)).slice(6), 'base64url').toString('hex');
  // Replace the one-entry si map with two k entries.
  const key = '616b5820' + bearer.spend_info.k;
  const duplicate = bytes.replace('a1' + key, 'a2' + key + key);
  expect(duplicate).not.toBe(bytes);
  for (const encoded of [
    'cashuA' + Buffer.from(json).toString('base64url'),
    'cashuB' + Buffer.from(duplicate, 'hex').toString('base64url'),
  ])
    await expect(prepare(encoded)).rejects.toThrow();
  expect(await repo.counterRepository.getCounter(receiveMint, v3Id)).toBeNull();
});

it('rejects ambiguous short IDs but resolves a unique prefix and retains full IDs', async () => {
  const short = token({ ...bearer, id: v3Id.slice(0, 16) });
  const first = await setup();
  expect((await first.prepare(short)).inputProofs[0]?.id).toBe(v3Id);
  const { prepare, repo } = await setup();
  await repo.keysetRepository.addKeyset({ ...v3, id: v3Id.slice(0, -1) + '0', active: false });
  await expect(prepare(short)).rejects.toThrow('ambiguous');
  await expect(prepare(getEncodedToken(token(bearer)))).rejects.toThrow('ambiguous');
  expect(await repo.counterRepository.getCounter(receiveMint, v3Id)).toBeNull();
  const full = JSON.stringify({ token: [{ mint: receiveMint, proofs: [bearer] }], unit: 'sat' });
  expect(
    (await prepare('cashuA' + Buffer.from(full).toString('base64url'))).inputProofs[0]?.id,
  ).toBe(v3Id);
});

class InterleavedRepositories extends ReceiveTestRepositories {
  beforeNext?: () => Promise<void>;
  conflict = false;
  attemptedWitness?: Proof['witness'];
  override async withTransaction<T>(
    work: (scope: RepositoryTransactionScope) => Promise<T>,
  ): Promise<T> {
    const before = this.beforeNext;
    this.beforeNext = undefined;
    await before?.();
    return super.withTransaction(async (scope) => {
      const result = await work(scope);
      if (this.conflict) {
        this.conflict = false;
        this.attemptedWitness = (
          await scope.receiveOperationRepository.getById('receive')
        )?.inputProofs[0]?.witness;
        throw new RepositoryTransactionConflictError();
      }
      return result;
    });
  }
}

it('reuses the signed witness across retryable storage conflicts', async () => {
  const repo = new InterleavedRepositories();
  const { api, prepare, swaps } = await setup(repo);
  const prepared = await prepare(token(bearer));
  repo.conflict = true;
  await api.execute(prepared);
  expect(repo.attemptedWitness).toBeTruthy();
  expect(swaps).toMatchObject([{ inputs: [{ witness: repo.attemptedWitness }] }]);
});

it.each(['cancel', 'inputs', 'outputs', 'revision'])(
  'fences a concurrent change before persisting signatures (%s)',
  async (change) => {
    const repo = new InterleavedRepositories();
    const { api, prepare, swaps, request } = await setup(repo);
    const prepared = await prepare(token(bearer, legacy));
    const counter = await repo.counterRepository.getCounter(receiveMint, v3Id);
    repo.beforeNext = async () => {
      if (change === 'cancel')
        return v3ReceiveSession(repo, receiveMint, request, noSeed).api.cancel(prepared.id);
      const stored = await repo.receiveOperationRepository.getById(prepared.id);
      if (stored?.state !== 'prepared') throw new Error('not prepared');
      if (change === 'inputs') stored.inputProofs.reverse();
      if (change === 'outputs') stored.outputData.keep.reverse();
      if (change === 'revision') stored.revision = 1;
      await repo.receiveOperationRepository.update(stored);
    };
    await expect(api.execute(prepared)).rejects.toBeInstanceOf(ReceiveOperationConflictError);
    expect(swaps).toHaveLength(0);
    expect((await api.get(prepared.id))?.state).toBe(
      change === 'cancel' ? 'rolled_back' : 'prepared',
    );
    expect(await repo.counterRepository.getCounter(receiveMint, v3Id)).toEqual(counter);
  },
);
