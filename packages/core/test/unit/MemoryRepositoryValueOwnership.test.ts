import { describe, it, expect } from 'bun:test';
import { Amount, type SerializedBlindedSignature } from '@cashu/cashu-ts';
import { MemoryAuthSessionRepository } from '../../repositories/memory/MemoryAuthSessionRepository';
import { MemoryCounterRepository } from '../../repositories/memory/MemoryCounterRepository';
import { MemoryHistoryRepository } from '../../repositories/memory/MemoryHistoryRepository';
import { MemoryKeyRingRepository } from '../../repositories/memory/MemoryKeyRingRepository';
import { MemoryLegacyMintQuoteRepository } from '../../repositories/memory/MemoryLegacyMintQuoteRepository';
import { MemoryMeltOperationRepository } from '../../repositories/memory/MemoryMeltOperationRepository';
import { MemoryMeltQuoteRepository } from '../../repositories/memory/MemoryMeltQuoteRepository';
import { MemoryMintOperationRepository } from '../../repositories/memory/MemoryMintOperationRepository';
import { MemoryMintQuoteRepository } from '../../repositories/memory/MemoryMintQuoteRepository';
import { MemoryPaymentRequestReceiveAttemptRepository } from '../../repositories/memory/MemoryPaymentRequestReceiveRepository';
import { MemoryKeysetRepository } from '../../repositories/memory/MemoryKeysetRepository';
import { MemoryMintRepository } from '../../repositories/memory/MemoryMintRepository';
import type { AuthSession } from '../../models/AuthSession';
import type { LegacyHistoryEntry } from '../../models/History';
import type { Keypair } from '../../models/Keypair';
import type { MeltQuote } from '../../models/MeltQuote';
import type { Mint } from '../../models/Mint';
import type { MintQuote } from '../../models/MintQuote';
import type { MeltOperation } from '../../operations/melt/MeltOperation';
import type { MintOperation } from '../../operations/mint/MintOperation';
import type { PaymentRequestReceiveAttempt } from '../../operations/paymentRequestReceive/PaymentRequestReceiveOperation';

const mintUrl = 'https://mint.test';

// Repository writes must be the only way to change stored records (#473).
describe('memory repositories own their stored values', () => {
  it('counter reads are detached', async () => {
    const repo = new MemoryCounterRepository();
    await repo.setCounter(mintUrl, 'ks', 1);

    const read = await repo.getCounter(mintUrl, 'ks');
    read!.counter = 99;

    expect((await repo.getCounter(mintUrl, 'ks'))!.counter).toBe(1);
  });

  it('auth session writes and reads are detached', async () => {
    const repo = new MemoryAuthSessionRepository();
    const session: AuthSession = {
      mintUrl,
      accessToken: 'a',
      expiresAt: 1,
      batPool: [{ id: 'ks', amount: Amount.from(1), secret: 's', C: 'c' }],
    };
    await repo.saveSession(session);

    session.accessToken = 'changed';
    session.batPool!.push({ id: 'ks', amount: Amount.from(2), secret: 's2', C: 'c2' });
    (await repo.getSession(mintUrl))!.batPool!.pop();
    (await repo.getAllSessions())[0]!.expiresAt = 99;

    const stored = await repo.getSession(mintUrl);
    expect(stored!.accessToken).toBe('a');
    expect(stored!.expiresAt).toBe(1);
    expect(stored!.batPool).toHaveLength(1);
  });

  it('mint writes and reads are detached', async () => {
    const repo = new MemoryMintRepository();
    const mint = {
      mintUrl,
      name: 'Test Mint',
      mintInfo: { name: 'Test Mint', nuts: {}, contact: [] },
      trusted: false,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as Mint;
    await repo.addNewMint(mint);

    mint.name = 'changed';
    (await repo.getMintByUrl(mintUrl)).trusted = true;
    (await repo.findMintByUrl(mintUrl))!.mintInfo.name = 'changed';
    (await repo.getAllMints())[0]!.updatedAt = 99;

    const stored = await repo.getMintByUrl(mintUrl);
    expect(stored.name).toBe('Test Mint');
    expect(stored.trusted).toBe(false);
    expect(stored.mintInfo.name).toBe('Test Mint');
    expect(stored.updatedAt).toBe(1);
    expect(await repo.getAllTrustedMints()).toHaveLength(0);
  });

  it('keyset writes and reads are detached', async () => {
    const repo = new MemoryKeysetRepository();
    const keypairs: Record<string, string> = { '1': 'pub1' };
    await repo.addKeyset({ mintUrl, id: 'ks', unit: 'sat', keypairs, active: true, feePpk: 0 });

    keypairs['2'] = 'pub2';
    (await repo.getKeysetById(mintUrl, 'ks'))!.active = false;
    (await repo.getKeysetsByMintUrl(mintUrl))[0]!.keypairs['1'] = 'evil';

    const stored = await repo.getKeysetById(mintUrl, 'ks');
    expect(stored!.active).toBe(true);
    expect(stored!.keypairs).toEqual({ '1': 'pub1' });
  });

  it('keypair writes and reads are detached', async () => {
    const repo = new MemoryKeyRingRepository();
    const keyPair: Keypair = { publicKeyHex: 'pub', secretKey: new Uint8Array([1, 2, 3]) };
    await repo.setPersistedKeyPair(keyPair);

    keyPair.secretKey[0] = 9;
    (await repo.getPersistedKeyPair('pub'))!.secretKey[1] = 9;
    (await repo.getLatestKeyPair())!.derivationIndex = 7;
    (await repo.getAllPersistedKeyPairs())[0]!.secretKey[2] = 9;

    const stored = await repo.getPersistedKeyPair('pub');
    expect(Array.from(stored!.secretKey)).toEqual([1, 2, 3]);
    expect(stored!.derivationIndex).toBeUndefined();
  });

  it('melt and mint operation writes and reads keep nested data detached', async () => {
    const melt = new MemoryMeltOperationRepository();
    const mint = new MemoryMintOperationRepository();
    for (const repo of [melt, mint] as const) {
      const operation = {
        id: 'op',
        mintUrl,
        quoteId: 'q',
        state: 'init',
        createdAt: 1,
        updatedAt: 1,
        nested: { secrets: ['a'] },
      } as unknown as MeltOperation & MintOperation;
      await repo.create(operation);

      (operation as unknown as { nested: { secrets: string[] } }).nested.secrets.push('b');
      const read = (await repo.getById('op')) as unknown as { nested: { secrets: string[] } };
      read.nested.secrets.push('c');

      const stored = (await repo.getById('op')) as unknown as { nested: { secrets: string[] } };
      expect(stored.nested.secrets).toEqual(['a']);
    }
  });

  it('mint quote writes and reads keep nested quote data detached', async () => {
    const repo = new MemoryMintQuoteRepository();
    const quote: MintQuote<'bolt11'> = {
      mintUrl,
      method: 'bolt11',
      quoteId: 'mq',
      quote: 'mq',
      request: 'lnbc1',
      unit: 'sat',
      expiry: null,
      reusable: false,
      amount: Amount.from(10),
      amountPaid: Amount.from(0),
      amountIssued: Amount.from(0),
      remoteUpdatedAt: null,
      state: 'UNPAID',
      quoteData: { amount: Amount.from(10) },
      createdAt: 1,
      updatedAt: 1,
    };
    await repo.upsertMintQuote(quote);
    const read = async () =>
      (await repo.getMintQuote(mintUrl, 'bolt11', 'mq')) as MintQuote<'bolt11'> | null;

    quote.quoteData.amount = Amount.from(99);
    (await read())!.quoteData.amount = Amount.from(98);
    (
      (await repo.getMintQuoteById({ mintUrl, quoteId: 'mq' })) as MintQuote<'bolt11'>
    ).quoteData.amount = Amount.from(97);
    ((await repo.getPendingMintQuotes())[0] as MintQuote<'bolt11'>).quoteData.amount =
      Amount.from(96);

    const stored = await read();
    expect(stored!.quoteData.amount.equals(Amount.from(10))).toBe(true);
  });

  it('melt quote writes and reads keep change signatures detached', async () => {
    const repo = new MemoryMeltQuoteRepository();
    const signature: SerializedBlindedSignature = {
      id: 'ks',
      amount: Amount.from(1),
      C_: 'c_',
    };
    const change = [signature];
    const quote = {
      mintUrl,
      method: 'bolt11',
      quoteId: 'mq',
      quote: 'mq',
      request: 'lnbc1',
      amount: Amount.from(5),
      unit: 'sat',
      expiry: 1,
      state: 'UNPAID',
      fee_reserve: Amount.from(1),
      change,
      createdAt: 1,
      updatedAt: 1,
    } as MeltQuote<'bolt11'>;
    const returned = await repo.upsertMeltQuote(quote);

    change.push(signature);
    returned.change!.push(signature);
    (await repo.getMeltQuote(mintUrl, 'bolt11', 'mq'))!.change!.push(signature);
    (await repo.getMeltQuoteById({ mintUrl, quoteId: 'mq' }))!.change!.push(signature);
    (await repo.getPendingMeltQuotes())[0]!.change!.push(signature);

    const stored = await repo.getMeltQuote(mintUrl, 'bolt11', 'mq');
    expect(stored!.change).toHaveLength(1);
  });

  it('legacy mint quote writes and list reads are detached', async () => {
    const repo = new MemoryLegacyMintQuoteRepository();
    const quote: MintQuote<'bolt12'> = {
      mintUrl,
      method: 'bolt12',
      quoteId: 'lq',
      quote: 'lq',
      request: 'lno1',
      unit: 'sat',
      expiry: null,
      reusable: true,
      amountPaid: Amount.from(0),
      amountIssued: Amount.from(0),
      remoteUpdatedAt: null,
      quoteData: { pubkey: 'original' },
      createdAt: 1,
      updatedAt: 1,
    };
    await repo.upsertMintQuote(quote);

    quote.quoteData.pubkey = 'changed';
    ((await repo.getPendingLegacyMintQuotes())[0] as MintQuote<'bolt12'>).quoteData.pubkey =
      'changed';

    const stored = (await repo.getPendingLegacyMintQuotes())[0] as MintQuote<'bolt12'>;
    expect(stored.quoteData.pubkey).toBe('original');
  });

  it('legacy history writes and reads are detached', async () => {
    const repo = new MemoryHistoryRepository();
    const metadata = { note: 'original' };
    const returned = await repo.addLegacyHistoryEntry({
      legacyHistoryId: 1,
      type: 'mint',
      createdAt: 1,
      mintUrl,
      unit: 'sat',
      amount: Amount.from(2),
      metadata,
    });
    const readFirst = async () =>
      (await repo.getPaginatedHistoryEntries(10, 0))[0] as LegacyHistoryEntry;

    metadata.note = 'changed';
    returned.metadata!.note = 'changed';
    (await readFirst()).metadata!.note = 'changed';

    expect((await readFirst()).metadata).toEqual({ note: 'original' });
  });

  it('payment request attempt payloads keep proof material detached', async () => {
    const repo = new MemoryPaymentRequestReceiveAttemptRepository();
    const proof = { id: 'ks', amount: 1, secret: 's', C: 'c', dleq: { e: 'e', s: 's', r: 'r' } };
    const attempt = {
      id: 'a1',
      requestOperationId: 'op1',
      transport: 'nostr',
      payloadHash: 'h1',
      mintUrl,
      unit: 'sat',
      grossAmount: Amount.from(1),
      state: 'received',
      payload: { mint: mintUrl, unit: 'sat', proofs: [proof] },
      createdAt: 1,
      updatedAt: 1,
    } as unknown as PaymentRequestReceiveAttempt;
    await repo.create(attempt);
    const readDleq = async () =>
      (await repo.getById('a1'))!.payload!.proofs[0] as unknown as { dleq: { e: string } };

    proof.dleq.e = 'changed';
    (await readDleq()).dleq.e = 'changed';

    expect((await readDleq()).dleq.e).toBe('e');
  });
});
