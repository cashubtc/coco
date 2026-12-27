import { Amount } from '@cashu/cashu-ts';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { MintQuote } from '../../models/MintQuote.ts';
import type { MintMethodQuoteSnapshot } from '../../operations/mint/MintMethodHandler.ts';
import {
  createBatchMintHarness,
  ownedKey,
  type BatchMintHarness,
} from '../fixtures/BatchMintHarness.ts';
import { ControlledSocket } from '../fixtures/ControlledSocket.ts';

describe.each(['memory', 'sqlite'] as const)('reusable Mint Quote freshness (%s)', (adapter) => {
  let h: BatchMintHarness;
  let database: Database | undefined;

  beforeEach(async () => {
    database = adapter === 'sqlite' ? new Database(':memory:') : undefined;
    h = await createBatchMintHarness({
      repo: database
        ? new SqlStorageRepositories({ database: new SqliteDb({ database }) })
        : undefined,
    });
  });

  afterEach(async () => {
    await h.dispose();
    h.uninstall();
    database?.close();
  });

  const ref = (quoteId = 'deposit') => ({
    mintUrl: h.mint.mintUrl,
    method: 'onchain' as const,
    quoteId,
  });
  const deposit = (quote = 'deposit', remoteUpdatedAt?: number) =>
    h.quote({
      quote,
      method: 'onchain',
      amountPaid: 16,
      pubkey: ownedKey.publicKeyHex,
      remoteUpdatedAt,
    });

  async function issue(quoteId = 'deposit') {
    const pending = await h.coco.ops.mint.prepare({ quote: ref(quoteId), amount: 4 });
    const result = await h.coco.ops.mint.execute(pending.id);
    expect(result.state).toBe('finalized');
    return result;
  }

  function holdNextQuoteCheck() {
    const checked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.mint.onQuoteChecked = () => {
      h.mint.onQuoteChecked = undefined;
      checked.resolve();
      return release.promise;
    };
    return { checked: checked.promise, release: release.resolve };
  }

  async function startWatchedPoll() {
    await h.dispose();
    const socket = new ControlledSocket();
    const held = holdNextQuoteCheck();
    h = await createBatchMintHarness({
      repo: h.repo,
      mint: h.mint,
      watchers: { mintOperationWatcher: {} },
      webSocketFactory: () => socket,
      subscriptions: { fastPollingIntervalMs: 60_000, slowPollingIntervalMs: 60_000 },
    });
    await held.checked;
    const delivered = Promise.withResolvers<Readonly<MintMethodQuoteSnapshot<'onchain'>>>();
    const { subId } = await h.coco.subscriptions.subscribe(
      h.mint.mintUrl,
      'onchain_mint_quote',
      [ref().quoteId],
      delivered.resolve,
    );
    return { socket, subId, release: held.release, payload: delivered.promise };
  }

  function nextUpdate(quoteId = 'deposit') {
    const update = Promise.withResolvers<MintQuote>();
    const off = h.coco.on('mint-quote:updated', ({ quote }) => {
      if (quote.quoteId !== quoteId) return;
      off();
      update.resolve(quote);
    });
    return update.promise;
  }

  it('clears a marker with a poll started after finalization without changing the wire payload', async () => {
    await deposit();
    const operation = await issue();
    expect((await h.coco.quotes.mint.get(ref()))?.staleAccountingToken).toBe(
      `mint:${operation.id}`,
    );

    const poll = await startWatchedPoll();
    const update = nextUpdate();
    poll.release();
    const payload = await poll.payload;
    expect(Object.isFrozen(payload)).toBe(true);
    expect(payload).not.toHaveProperty('staleAccountingToken');
    expect(payload).not.toHaveProperty('observedStaleToken');
    expect(payload.amount_issued).toEqual(Amount.from(4));
    expect(await update).not.toHaveProperty('staleAccountingToken');
    expect(await h.coco.quotes.mint.get(ref())).not.toHaveProperty('staleAccountingToken');
  });

  it('confirms each member of one NUT-29 poll against its own captured marker', async () => {
    await deposit();
    await deposit('sibling');
    const conflicting = await deposit('conflicting');
    await issue();
    await issue('sibling');
    const prior = await issue('conflicting');
    conflicting.request = 'unrelated-request';
    const poll = await startWatchedPoll();
    const updated = nextUpdate();
    const sibling = nextUpdate('sibling');
    const later = await issue().finally(poll.release);
    expect(await updated).toMatchObject({
      amountIssued: Amount.from(4),
      staleAccountingToken: `mint:${later.id}`,
    });
    expect(await sibling).not.toHaveProperty('staleAccountingToken');
    // The conflicting observation is silent. Drain all three watcher writes before reading it.
    await h.dispose();
    expect(await h.coco.quotes.mint.get(ref('conflicting'))).toMatchObject({
      amountIssued: Amount.zero(),
      staleAccountingToken: `mint:${prior.id}`,
    });
    const checks = h.mint.requests.filter(({ path }) => path === '/v1/mint/quote/onchain/check');
    expect(checks).toHaveLength(1);
    expect(checks[0]?.body).toMatchObject({
      quotes: expect.arrayContaining(['deposit', 'sibling', 'conflicting']),
    });
  });

  it.each([false, true])(
    'keeps a later issuance marked through an earlier poll and a WebSocket notification (already stale: %j)',
    async (alreadyStale) => {
      const remote = await deposit();
      if (alreadyStale) await issue();
      remote.amountPaid = 20;
      const poll = await startWatchedPoll();
      const update = nextUpdate();
      const operation = await issue().finally(poll.release);
      const token = `mint:${operation.id}`;
      const polled = await update;
      expect(polled.staleAccountingToken).toBe(token);
      expect(polled.amountPaid).toEqual(Amount.from(20));
      expect(polled.amountIssued).toEqual(Amount.from(alreadyStale ? 4 : 0));

      const notification = nextUpdate();
      poll.socket.emit('message', {
        data: JSON.stringify({
          jsonrpc: '2.0',
          method: 'subscribe',
          params: { subId: poll.subId, payload: h.mint.quoteResponse(remote.quote) },
        }),
      });
      const pushed = await notification;
      expect(pushed.amountIssued).toEqual(Amount.from(alreadyStale ? 8 : 4));
      expect(pushed.staleAccountingToken).toBe(token);
      expect(await h.coco.quotes.mint.get(ref())).toEqual(pushed);
    },
  );

  it('silently confirms unchanged accounting after Restore with and without updated_at', async () => {
    const numbered = await deposit('numbered');
    await deposit('unversioned');
    const members = ['numbered', 'unversioned'].map((quoteId) => ({ quoteId, amount: 4 }));
    h.mint.batchBehaviors.push('issue-then-drop');
    const batch = await h.coco.ops.mint.batch.execute({
      mintUrl: h.mint.mintUrl,
      method: 'onchain',
      members,
    });
    expect(batch.state).toBe('executing');

    // The mint has issued both members. Observe that issuance before recovery finds the proofs.
    numbered.remoteUpdatedAt = 42;
    for (const { quoteId } of members) {
      const observed = await h.coco.quotes.mint.refresh(ref(quoteId));
      expect(observed.amountIssued).toEqual(Amount.from(4));
      expect(observed.remoteUpdatedAt).toBe(quoteId === 'numbered' ? 42 : null);
    }
    const updates: MintQuote[] = [];
    h.coco.on('mint-quote:updated', ({ quote }) => {
      updates.push(quote);
    });
    await h.coco.ops.mint.batch.recovery.run();
    expect((await h.coco.ops.mint.batch.get(batch.id))?.state).toBe('finalized');
    expect(h.mint.requests.some(({ path }) => path === '/v1/restore')).toBe(true);
    for (const { quoteId } of members) {
      const identity = ref(quoteId);
      expect((await h.coco.quotes.mint.get(identity))?.staleAccountingToken).toBe(
        `batch:${batch.id}`,
      );
      const refreshed = await h.coco.quotes.mint.refresh(identity);
      expect(refreshed).not.toHaveProperty('staleAccountingToken');
      expect(await h.coco.quotes.mint.get(identity)).toEqual(refreshed);
    }
    expect(updates).toEqual([]);
  });

  it('retains the marker through stale, conflicting and invalid checks until a valid refresh', async () => {
    const remote = await deposit('deposit', 20);
    const operation = await issue();
    const stale = await h.coco.quotes.mint.get(ref());
    if (!stale) throw new Error('Missing canonical quote after finalization');
    expect(stale.staleAccountingToken).toBe(`mint:${operation.id}`);
    const updates: MintQuote[] = [];
    h.coco.on('mint-quote:updated', ({ quote }) => {
      updates.push(quote);
    });
    for (const [timestamp, issued] of [
      [19, 4],
      [20, 4],
      [21, 17],
    ] as const) {
      remote.remoteUpdatedAt = timestamp;
      remote.amountIssued = issued;
      expect(await h.coco.quotes.mint.refresh(ref())).toEqual(stale);
      expect(await h.coco.quotes.mint.get(ref())).toEqual(stale);
    }
    expect(updates).toEqual([]);
    remote.amountIssued = 4;
    const fresh = await h.coco.quotes.mint.refresh(ref());
    expect(fresh).not.toHaveProperty('staleAccountingToken');
    expect(fresh.amountIssued).toEqual(Amount.from(4));
    expect(updates).toEqual([fresh]);
  });

  it('keeps the latest issuance marker across an overlapping first and second refresh', async () => {
    const remote = await deposit();
    for (const paid of [20, 24]) {
      remote.amountPaid = paid;
      const held = holdNextQuoteCheck();
      const refresh = h.coco.quotes.mint.refresh(ref());
      await held.checked;
      const operation = await issue().finally(held.release);
      const observed = await refresh;
      expect(observed.amountPaid).toEqual(Amount.from(paid));
      expect(observed.amountIssued).toEqual(Amount.from(paid === 20 ? 0 : 4));
      expect(observed.staleAccountingToken).toBe(`mint:${operation.id}`);
      expect(await h.coco.quotes.mint.get(ref())).toEqual(observed);
    }

    const fresh = await h.coco.quotes.mint.refresh(ref());
    expect(fresh.amountIssued).toEqual(Amount.from(8));
    expect(fresh).not.toHaveProperty('staleAccountingToken');
  });

  it.each(['pending', 'executing'] as const)(
    'confirms earlier issuance when checking an underfunded %s operation',
    async (state) => {
      await deposit();
      const first = await issue();
      expect((await h.coco.quotes.mint.get(ref()))?.staleAccountingToken).toBe(`mint:${first.id}`);
      const next = await h.coco.ops.mint.prepare({ quote: ref(), amount: 16 });
      if (state === 'executing') {
        // Simulate an interrupted operation with no recoverable signatures.
        await h.repo.mintOperationRepository.update({ ...next, state });
      }

      expect((await h.coco.ops.mint.refresh(next.id)).state).toBe(state);
      const observed = await h.coco.quotes.mint.get(ref());
      expect(observed?.amountIssued).toEqual(Amount.from(4));
      expect(observed).not.toHaveProperty('staleAccountingToken');
    },
  );
});
