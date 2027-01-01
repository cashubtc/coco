import { Amount, type OutputDataCreator, type OutputDataLike, type Token } from '@cashu/cashu-ts';
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { createSendEnvironment } from '../fixtures/SendEnvironment.ts';
import { preparedSend, pendingSend } from '../fixtures/SendOperation.ts';
import { testMintInfo, testMintKeysetId } from '../fixtures/MintMetadata.ts';
import { deserializeOutputData } from '../../utils.ts';
import type { CoreProof } from '../../types';
import type {
  PreparedSendOperation,
  PendingSendOperation,
  SendOperation,
} from '../../operations/send/SendOperation';
import { MintOperationError, NetworkError, OutputKeysetInactiveError } from '../../models/Error.ts';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';
import { SendOpsApi } from '../../api/SendOpsApi.ts';
import { ProofStateWatcherService } from '../../services/watchers/ProofStateWatcherService.ts';
import type { SubscriptionManager, SubscriptionCallback } from '../../infra/SubscriptionManager.ts';

type Environment = Awaited<ReturnType<typeof createSendEnvironment>>;

describe('SendOperationService', () => {
  const mintUrl = 'https://mint.test';
  const keysetId = testMintKeysetId();
  const usdKeysetId = testMintKeysetId('usd');

  let environment: Environment;
  let repositories: Environment['repositories'];
  let sendOpRepo: Environment['repositories']['sendOperationRepository'];
  let proofRepo: Environment['repositories']['proofRepository'];
  let metadataRemote: Environment['metadataRemote'];
  let remote: Environment['remote'];
  let eventBus: Environment['eventBus'];
  let logger: Environment['logger'];
  let service: Environment['service'];
  let loadSeed: Environment['loadSeed'];
  let transactionRunner: Environment['transactionRunner'];

  const makeProof = (secret: string, amount: number, unit = 'sat'): CoreProof =>
    ({
      amount: Amount.from(amount),
      C: `C_${secret}`,
      id: unit === 'sat' ? keysetId : usdKeysetId,
      secret,
      mintUrl,
      unit,
      state: 'ready',
    }) as CoreProof;

  const unitAmount = (amount: number, unit = 'sat') => ({
    amount: Amount.from(amount),
    unit,
  });

  const buildService = (outputDataCreator?: OutputDataCreator) =>
    environment.buildService({ eventBus, outputDataCreator });

  const prepareExact = async (secret = 'proof-1', amount = 100) => {
    await proofRepo.saveProofs(mintUrl, [makeProof(secret, amount)]);
    return service.prepare(await service.init(mintUrl, unitAmount(amount)));
  };

  const makeSwapPrepared = async (id: string): Promise<PreparedSendOperation> => {
    const input = makeProof(`${id}-input`, 100);
    await proofRepo.saveProofs(mintUrl, [input]);
    await proofRepo.reserveProofs(mintUrl, [input.secret], id);
    const prepared = preparedSend(id, [input], [makeProof(`${id}-send`, 100)]);
    await sendOpRepo.create(prepared);
    return prepared;
  };

  const completionPaths = ['recovery', 'refresh', 'finalize', 'notification'] as const;
  const completeThrough = (
    path: (typeof completionPaths)[number],
    operationId: string,
    secret: string,
  ) => {
    const api = new SendOpsApi(service);
    return {
      recovery: () => api.recovery.run(),
      refresh: () => api.refresh(operationId),
      finalize: () => api.finalize(operationId),
      notification: () => service.applyProofStateObservation(operationId, [secret]),
    }[path]();
  };

  beforeEach(async () => {
    environment = await createSendEnvironment(['sat', 'usd']);
    ({
      repositories,
      remote,
      metadataRemote,
      eventBus,
      logger,
      loadSeed,
      service,
      transactionRunner,
    } = environment);
    sendOpRepo = repositories.sendOperationRepository;
    proofRepo = repositories.proofRepository;
  });

  it('prepares concurrent sends from the same mint without reusing proofs', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('proof-1', 10), makeProof('proof-2', 10)]);

    const firstInit = await service.init(mintUrl, unitAmount(10));
    const secondInit = await service.init(mintUrl, unitAmount(10));

    const [firstPrepared, secondPrepared] = await Promise.all([
      service.prepare(firstInit),
      service.prepare(secondInit),
    ]);
    expect(firstPrepared.state).toBe('prepared');
    expect(secondPrepared.state).toBe('prepared');
    expect(firstPrepared.inputProofSecrets).not.toEqual(secondPrepared.inputProofSecrets);
  });

  it('completes asynchronous preflight before opening a repository transaction', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('proof-1', 10)]);
    const init = await service.init(mintUrl, unitAmount(10));
    loadSeed.mockImplementationOnce(async () => {
      throw new Error('seed unavailable');
    });

    await expect(service.prepare(init)).rejects.toThrow('seed unavailable');

    expect(repositories.transactionCount).toBe(0);
    expect(
      (await proofRepo.getProofBySecret(mintUrl, 'proof-1'))?.usedByOperationId,
    ).toBeUndefined();
    expect(await sendOpRepo.getById(init.id)).toBeNull();
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toBeNull();
  });

  it('normalizes the mint URL before querying trust through the repository', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('normalized-input', 10)]);
    const operation = await service.init(`${mintUrl}/`, unitAmount(10));
    const prepared = await service.prepare(operation);
    expect(prepared.mintUrl).toBe(mintUrl);
    expect(prepared.inputProofSecrets).toEqual(['normalized-input']);
  });

  it('lets the P2PK handler fix randomized outputs before atomic preparation', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('p2pk-input', 10)]);
    const fixedOutput = {
      blindedMessage: { id: keysetId, amount: Amount.from(10), B_: 'p2pk-B' },
      blindingFactor: 1n,
      secret: new Uint8Array([1, 2, 3]),
      toProof: () => {
        throw new Error('not used');
      },
    } satisfies OutputDataLike;
    const createP2PKData = mock(() => [fixedOutput]);
    service = buildService(makeOutputDataCreator({ createP2PKData }));
    const operation = await service.init(mintUrl, unitAmount(10), {
      method: 'p2pk',
      methodData: {
        pubkey: '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
      },
    });

    const prepared = await service.prepare(operation);

    expect(createP2PKData).toHaveBeenCalledTimes(1);
    expect(prepared.needsSwap).toBe(true);
    expect(prepared.outputData?.send[0]?.blindedMessage.B_).toBe('p2pk-B');
    expect((await proofRepo.getProofBySecret(mintUrl, 'p2pk-input'))?.usedByOperationId).toBe(
      prepared.id,
    );
    expect(await repositories.counterRepository.getCounter(mintUrl, keysetId)).toBeNull();
  });

  it('emits send:prepared after the prepared state is persisted', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('proof-1', 100)]);

    const initOp = await service.init(mintUrl, unitAmount(100));
    const stored = Promise.withResolvers<SendOperation | null>();
    let lockedDuringEvent: boolean | undefined;
    eventBus.on('send:prepared', ({ operationId }) => {
      lockedDuringEvent = service.isOperationLocked(operationId);
      stored.resolve(sendOpRepo.getById(operationId));
    });

    const preparedOp = await service.prepare(initOp);

    expect(preparedOp.state).toBe('prepared');
    expect((await stored.promise)?.state).toBe('prepared');
    expect(lockedDuringEvent).toBe(false);
  });

  it('does not publish a prepared event until the transaction runner resolves', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('event-boundary-proof', 10)]);
    const operation = await service.init(mintUrl, unitAmount(10));
    const realRun = transactionRunner.run.bind(transactionRunner);
    let releaseRunner!: () => void;
    let markCommitted!: () => void;
    const holdRunner = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    const committed = new Promise<void>((resolve) => {
      markCommitted = resolve;
    });
    transactionRunner.run = async (work) => {
      const result = await realRun(work);
      markCommitted();
      await holdRunner;
      return result;
    };
    let eventCount = 0;
    eventBus.on('send:prepared', () => {
      eventCount++;
    });

    const preparation = service.prepare(operation);
    await committed;
    expect(eventCount).toBe(0);
    releaseRunner();
    await preparation;
    expect(eventCount).toBe(1);
  });

  it('releases the mint lock before publishing committed preparation events', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('proof-1', 10), makeProof('proof-2', 10)]);
    const first = await service.init(mintUrl, unitAmount(10));
    const second = await service.init(mintUrl, unitAmount(10));
    const nested = Promise.withResolvers<PreparedSendOperation>();

    eventBus.once('send:prepared', async () => {
      nested.resolve(service.prepare(second));
      await nested.promise;
    });

    const prepared = await service.prepare(first);

    expect(prepared.state).toBe('prepared');
    const next = await nested.promise;
    expect(next.state).toBe('prepared');
    expect(prepared.inputProofSecrets).not.toEqual(next.inputProofSecrets);
  });

  it('emits send:pending after the pending state is persisted', async () => {
    const preparedOp = await prepareExact();
    const stored = Promise.withResolvers<SendOperation | null>();
    const proof = Promise.withResolvers<CoreProof | null>();
    const locks: boolean[] = [];

    eventBus.on('send:pending', ({ operationId }) => {
      locks.push(service.isOperationLocked(operationId));
      stored.resolve(sendOpRepo.getById(operationId));
    });
    eventBus.on('proofs:state-changed', ({ secrets, state }) => {
      if (state !== 'inflight') return;
      locks.push(service.isOperationLocked(preparedOp.id));
      proof.resolve(proofRepo.getProofBySecret(mintUrl, secrets[0]!));
    });

    const result = await service.execute(preparedOp);

    expect(result.operation.state).toBe('pending');
    expect((await stored.promise)?.state).toBe('pending');
    expect((await proof.promise)?.state).toBe('inflight');
    expect(locks).toEqual([false, false]);
  });

  it.each(['exact', 'swap'] as const)(
    'publishes pending before an immediate watcher notification finalizes the %s send',
    async (mode) => {
      const prepared =
        mode === 'exact' ? await prepareExact() : await makeSwapPrepared('event-order');
      remote.swap.mockResolvedValue({ keep: [], send: [makeProof('event-order-send', 100)] });

      const acquired = Promise.withResolvers<void>();
      const finalized = Promise.withResolvers<void>();
      const unsubscribe = mock(async () => {});
      const subscriptions = {
        subscribeBatch: async (
          _mintUrl: string,
          _kind: string,
          filters: readonly string[],
          callback: SubscriptionCallback<{ Y: string; state: 'SPENT' }>,
        ) => {
          // The mint can report SPENT before local subscription setup has returned.
          const payload = { Y: filters[0]!, state: 'SPENT' as const };
          await Promise.all([callback(payload), callback(payload)]);
          await acquired.promise;
          return { subId: 'event-order-sub', unsubscribe, removeFilter: unsubscribe };
        },
      };
      const watcher = new ProofStateWatcherService(
        subscriptions as unknown as SubscriptionManager,
        repositories.mintRepository,
        service,
        eventBus,
        logger,
        { watchExistingInflightOnStart: false },
      );
      await watcher.start();

      const events: string[] = [];
      eventBus.on('send:pending', () => {
        events.push('pending');
      });
      eventBus.on('send:finalized', () => {
        events.push('finalized');
        finalized.resolve();
      });

      try {
        const { operation } = await service.execute(prepared);
        expect(operation.state).toBe('pending');
        await finalized.promise;
        expect((await service.getOperation(prepared.id))?.state).toBe('finalized');
        expect(events).toEqual(['pending', 'finalized']);
      } finally {
        acquired.resolve();
        await watcher.stop();
      }
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    },
  );

  it('executes an exact match without opening a remote session', async () => {
    const preparedOp = await prepareExact();

    const result = await service.execute(preparedOp);

    expect(result.operation.state).toBe('pending');
    expect(result.operation.revision).toBe(1);
    expect(result.token.proofs.map((proof) => proof.secret)).toEqual(['proof-1']);
    expect(remote.open).not.toHaveBeenCalled();
    expect(remote.swap).not.toHaveBeenCalled();
  });

  it('uses only the caller operation id and reloads authoritative exact-send data', async () => {
    const preparedOp = await prepareExact();

    const result = await service.execute({
      ...preparedOp,
      inputProofSecrets: ['stale-caller-secret'],
      revision: 999,
    });

    expect(result.token.proofs.map((proof) => proof.secret)).toEqual(['proof-1']);
    expect(result.operation.inputProofSecrets).toEqual(['proof-1']);
  });

  it('returns the committed exact Send when a listener fails', async () => {
    const preparedOp = await prepareExact();
    eventBus.on('send:pending', () => {
      throw new Error('listener failed');
    });

    const result = await service.execute(preparedOp);

    expect(result.operation.state).toBe('pending');
    expect((await sendOpRepo.getById(preparedOp.id))?.state).toBe('pending');
  });

  it('commits swap execution before transport and applies the response after transport', async () => {
    const prepared = await makeSwapPrepared('swap-boundary');
    let stateDuringTransport: string | undefined;
    let revisionDuringTransport: number | undefined;
    let memoDuringTransport: string | undefined;
    let pendingEventLocked = true;
    remote.swap.mockImplementation(async (request) => {
      const stored = await sendOpRepo.getById(prepared.id);
      stateDuringTransport = stored?.state;
      revisionDuringTransport = stored?.revision;
      memoDuringTransport = stored?.executionMemo;
      expect(request.inputProofs.map((proof) => proof.secret)).toEqual(prepared.inputProofSecrets);
      expect(request.outputData).toEqual(prepared.outputData!);
      return {
        keep: [],
        send: [
          {
            id: keysetId,
            secret: `${prepared.id}-send`,
            amount: Amount.from(100),
            C: 'C-swap-send',
          },
        ],
      };
    });
    eventBus.on('send:pending', () => {
      pendingEventLocked = service.isOperationLocked(prepared.id);
    });

    const result = await service.execute(prepared, { memo: '  durable memo  ' });

    expect(stateDuringTransport).toBe('executing');
    expect(revisionDuringTransport).toBe(1);
    expect(memoDuringTransport).toBe('durable memo');
    expect(pendingEventLocked).toBe(false);
    expect(result.operation.state).toBe('pending');
    expect(result.operation.revision).toBe(2);
    expect(result.token.memo).toBe('durable memo');
    expect((await proofRepo.getProofBySecret(mintUrl, prepared.inputProofSecrets[0]!))?.state).toBe(
      'spent',
    );
    expect((await proofRepo.getProofBySecret(mintUrl, `${prepared.id}-send`))?.state).toBe(
      'inflight',
    );
  });

  it('leaves an ambiguous swap failure executing for recovery', async () => {
    const prepared = await makeSwapPrepared('swap-ambiguous');
    remote.swap.mockRejectedValue(new NetworkError('connection lost'));

    await expect(service.execute(prepared)).rejects.toThrow('connection lost');

    const stored = await sendOpRepo.getById(prepared.id);
    expect(stored?.state).toBe('executing');
    expect(stored?.revision).toBe(1);
    expect(
      (await proofRepo.getProofBySecret(mintUrl, prepared.inputProofSecrets[0]!))
        ?.usedByOperationId,
    ).toBe(prepared.id);
  });

  it.each([11001, 11002, 11003, 11004, 99999])(
    'retains the exact request and reservation after ambiguous mint error %i',
    async (code) => {
      const prepared = await makeSwapPrepared(`swap-error-${code}`);
      const rolledBack = mock(() => {});
      eventBus.on('send:rolled-back', rolledBack);
      remote.swap.mockRejectedValue(new MintOperationError(code, 'uncertain swap outcome'));

      await expect(service.execute(prepared)).rejects.toThrow('uncertain swap outcome');

      const stored = await sendOpRepo.getById(prepared.id);
      expect(stored?.state).toBe('executing');
      if (stored?.state !== 'executing') throw new Error('Expected executing Send');
      expect(stored.inputProofSecrets).toEqual(prepared.inputProofSecrets);
      expect(stored.outputData).toEqual(prepared.outputData);
      expect(
        (await proofRepo.getProofBySecret(mintUrl, prepared.inputProofSecrets[0]!))
          ?.usedByOperationId,
      ).toBe(prepared.id);
      expect(rolledBack).not.toHaveBeenCalled();
    },
  );

  it('does not begin or mask a definitive-looking wallet preflight failure', async () => {
    const prepared = await makeSwapPrepared('swap-preflight-failure');
    remote.open.mockImplementationOnce(() => {
      throw new MintOperationError(12001, 'Could not load active keyset');
    });

    await expect(service.execute(prepared)).rejects.toThrow('Could not load active keyset');

    const stored = await sendOpRepo.getById(prepared.id);
    expect(stored?.state).toBe('prepared');
    expect(stored?.revision).toBe(0);
    expect(
      (await proofRepo.getProofBySecret(mintUrl, prepared.inputProofSecrets[0]!))
        ?.usedByOperationId,
    ).toBe(prepared.id);
  });

  it('atomically rolls back a definitive mint rejection after the transport boundary', async () => {
    const prepared = await makeSwapPrepared('swap-rejected');
    remote.swap.mockRejectedValue(new MintOperationError(12001, 'Keyset is not known'));
    let rolledBackEventLocked = true;
    eventBus.on('send:rolled-back', () => {
      rolledBackEventLocked = service.isOperationLocked(prepared.id);
    });

    await expect(service.execute(prepared)).rejects.toThrow('Keyset is not known');

    const stored = await sendOpRepo.getById(prepared.id);
    expect(stored?.state).toBe('rolled_back');
    expect(stored?.error).toBe('Keyset is not known');
    expect(rolledBackEventLocked).toBe(false);
    expect(
      (await proofRepo.getProofBySecret(mintUrl, prepared.inputProofSecrets[0]!))
        ?.usedByOperationId,
    ).toBeUndefined();
  });

  it('returns committed swap state when a live event listener fails', async () => {
    const prepared = await makeSwapPrepared('swap-event-failure');
    remote.swap.mockResolvedValue({
      keep: [],
      send: [
        {
          id: keysetId,
          secret: `${prepared.id}-send`,
          amount: Amount.from(100),
          C: 'C-swap-send',
        },
      ],
    });
    eventBus.on('send:pending', () => {
      throw new Error('listener failed');
    });

    const result = await service.execute(prepared);

    expect(result.operation.state).toBe('pending');
    expect(remote.swap).toHaveBeenCalledTimes(1);
    expect((await sendOpRepo.getById(prepared.id))?.state).toBe('pending');
  });

  it('prepares and executes a custom-unit send without selecting sat proofs', async () => {
    await proofRepo.saveProofs(mintUrl, [
      makeProof('sat-proof', 100, 'sat'),
      makeProof('usd-proof', 100, 'usd'),
    ]);

    const initOp = await service.init(mintUrl, unitAmount(100, 'USD'));
    const preparedOp = await service.prepare(initOp);
    const result = await service.execute(preparedOp);

    expect(preparedOp.unit).toBe('usd');
    expect(preparedOp.inputProofSecrets).toEqual(['usd-proof']);
    expect(result.token.unit).toBe('usd');
    expect(result.operation.unit).toBe('usd');
    expect(result.token.proofs.map((proof) => proof.secret)).toEqual(['usd-proof']);

    const satProof = await proofRepo.getProofBySecret(mintUrl, 'sat-proof');
    expect(satProof?.state).toBe('ready');
    expect(satProof?.usedByOperationId).toBeUndefined();
  });

  it('serializes competing finalization attempts and returns idempotently', async () => {
    const pendingOp = {
      ...pendingSend('send-op-pending', [makeProof('proof-1', 100)]),
      revision: undefined,
    };
    await sendOpRepo.create(pendingOp);
    await proofRepo.saveProofs(mintUrl, [
      { ...makeProof('proof-1', 100), state: 'spent', usedByOperationId: pendingOp.id },
    ]);

    await expect(
      Promise.all([service.finalize(pendingOp.id), service.finalize(pendingOp.id)]),
    ).resolves.toEqual([undefined, undefined]);

    const persisted = await sendOpRepo.getById(pendingOp.id);
    expect(persisted?.state).toBe('finalized');
  });

  it('keeps finalization persistence inside the Send transaction runner', async () => {
    const pendingOp = {
      ...pendingSend('send-op-custom-finalize', [makeProof('proof-1', 100)]),
      revision: undefined,
    };
    await sendOpRepo.create(pendingOp);
    await proofRepo.saveProofs(mintUrl, [
      { ...makeProof('proof-1', 100), state: 'spent', usedByOperationId: pendingOp.id },
    ]);

    await service.finalize(pendingOp.id);

    expect(repositories.transactionCount).toBe(1);
    expect((await sendOpRepo.getById(pendingOp.id))?.state).toBe('finalized');
  });

  it.each([...completionPaths])(
    'finishes an already released Send through %s and only publishes committed changes',
    async (path) => {
      const proof = makeProof('released-input', 100);
      await proofRepo.saveProofs(mintUrl, [proof]);
      const prepared = await service.prepare(await service.init(mintUrl, unitAmount(100)));
      const { operation } = await service.execute(prepared);
      await sendOpRepo.update({ ...operation, revision: 0 });
      await proofRepo.setProofState(mintUrl, [proof.secret], 'spent');
      await proofRepo.releaseProofs(mintUrl, [proof.secret]);
      remote.checkProofStates.mockResolvedValue([
        { Y: 'released-input-Y', state: 'SPENT', witness: null },
      ]);
      const releases = mock(() => {});
      const finalized = mock(async () => {
        expect(repositories.transactionOpen).toBe(false);
        expect((await sendOpRepo.getById(operation.id))?.state).toBe('finalized');
      });
      eventBus.on('proofs:released', releases);
      eventBus.on('send:finalized', finalized);
      const complete = () => completeThrough(path, operation.id, proof.secret);

      await complete();
      await complete();

      expect((await sendOpRepo.getById(operation.id))?.state).toBe('finalized');
      expect(finalized).toHaveBeenCalledTimes(1);
      expect(releases).not.toHaveBeenCalled();
    },
  );

  describe('legacy tokenless P2PK completion', () => {
    async function persistTokenlessPending(): Promise<PendingSendOperation> {
      const prepared = await makeSwapPrepared('legacy-tokenless');
      const output = prepared.outputData!.send[0]!;
      const operation: PendingSendOperation = {
        ...prepared,
        method: 'p2pk',
        methodData: {
          pubkey: '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
        },
        state: 'pending',
        revision: 0,
        token: undefined,
        outputData: {
          keep: [],
          send: [
            { ...output, blindedMessage: { ...output.blindedMessage, amount: 50 } },
            {
              ...output,
              blindedMessage: { ...output.blindedMessage, amount: 50, B_: 'second-output' },
              secret: Buffer.from('legacy-tokenless-send-2').toString('hex'),
            },
          ],
        },
      };
      await sendOpRepo.update(operation);
      await proofRepo.setProofState(mintUrl, operation.inputProofSecrets, 'spent');
      remote.checkProofStates.mockImplementation(async (proofs) => {
        expect(repositories.transactionOpen).toBe(false);
        return proofs.map((proof) => ({ Y: `Y-${proof.secret}`, state: 'SPENT', witness: null }));
      });
      return (await sendOpRepo.getById(operation.id)) as PendingSendOperation;
    }

    it.each([...completionPaths])(
      'verifies the persisted allocation through %s without fabricating a token or proofs',
      async (path) => {
        const operation = await persistTokenlessPending();
        const finalized = mock(async () => {
          expect(repositories.transactionOpen).toBe(false);
          expect((await sendOpRepo.getById(operation.id))?.state).toBe('finalized');
        });
        const saved = mock(() => {});
        const released = mock(() => {});
        eventBus.on('send:finalized', finalized);
        eventBus.on('proofs:saved', saved);
        eventBus.on('proofs:released', released);
        const complete = () => completeThrough(path, operation.id, 'legacy-tokenless-send');

        await complete();
        await complete();

        expect(remote.checkProofStates).toHaveBeenCalledTimes(1);
        expect(remote.checkProofStates).toHaveBeenCalledWith([
          { id: keysetId, secret: 'legacy-tokenless-send' },
          { id: keysetId, secret: 'legacy-tokenless-send-2' },
        ]);
        const stored = await sendOpRepo.getById(operation.id);
        expect(stored).toMatchObject({ state: 'finalized', revision: 1, token: undefined });
        expect(stored && 'outputData' in stored ? stored.outputData : undefined).toEqual(
          operation.outputData,
        );
        expect(
          await proofRepo.getProofsBySecrets(mintUrl, [
            'legacy-tokenless-send',
            'legacy-tokenless-send-2',
          ]),
        ).toEqual([]);
        expect(
          (await proofRepo.getProofBySecret(mintUrl, operation.inputProofSecrets[0]!))
            ?.usedByOperationId,
        ).toBeUndefined();
        expect(finalized).toHaveBeenCalledTimes(1);
        expect(released).toHaveBeenCalledTimes(1);
        expect(saved).not.toHaveBeenCalled();
        expect(remote.swap).not.toHaveBeenCalled();
        expect(remote.restoreOutputs).not.toHaveBeenCalled();
      },
    );

    it.each(['UNSPENT', 'PENDING', 'incomplete', 'offline'] as const)(
      'preserves the pending operation and reservations after %s observations',
      async (outcome) => {
        const operation = await persistTokenlessPending();
        remote.checkProofStates.mockImplementation(async () => {
          if (outcome === 'offline') throw new Error('mint unavailable');
          const spent = { Y: 'Y-first', state: 'SPENT' as const, witness: null };
          return outcome === 'incomplete'
            ? [spent]
            : [spent, { Y: 'Y-second', state: outcome, witness: null }];
        });

        await expect(service.finalize(operation.id)).rejects.toThrow();
        await new SendOpsApi(service).refresh(operation.id);

        expect(await sendOpRepo.getById(operation.id)).toEqual(operation);
        expect(
          (await proofRepo.getProofBySecret(mintUrl, operation.inputProofSecrets[0]!))
            ?.usedByOperationId,
        ).toBe(operation.id);
      },
    );

    it('rejects a stale observation when the operation changes during the mint check', async () => {
      const operation = await persistTokenlessPending();
      remote.checkProofStates.mockImplementation(async (proofs) => {
        await sendOpRepo.update({ ...operation, revision: 1 });
        return proofs.map((proof) => ({ Y: `Y-${proof.secret}`, state: 'SPENT', witness: null }));
      });

      await expect(service.finalize(operation.id)).rejects.toThrow('legacy P2PK');

      expect((await sendOpRepo.getById(operation.id))?.state).toBe('pending');
      expect(
        (await proofRepo.getProofBySecret(mintUrl, operation.inputProofSecrets[0]!))
          ?.usedByOperationId,
      ).toBe(operation.id);
    });

    it('updates existing owned output proofs while leaving absent outputs unmaterialized', async () => {
      const operation = await persistTokenlessPending();
      await proofRepo.saveProofs(mintUrl, [
        {
          ...makeProof('legacy-tokenless-send', 50),
          state: 'inflight',
          createdByOperationId: operation.id,
        },
      ]);
      const spent = mock(() => {});
      eventBus.on('proofs:state-changed', spent);

      await service.finalize(operation.id);

      expect((await proofRepo.getProofBySecret(mintUrl, 'legacy-tokenless-send'))?.state).toBe(
        'spent',
      );
      expect(await proofRepo.getProofBySecret(mintUrl, 'legacy-tokenless-send-2')).toBeNull();
      expect(spent).toHaveBeenCalledWith({
        mintUrl,
        secrets: ['legacy-tokenless-send'],
        state: 'spent',
      });
    });
  });

  it('completes an empty legacy reclaim in one transaction without a Swap', async () => {
    const pendingOp = pendingSend('send-op-legacy-reclaim', [makeProof('proof-1', 100)]);
    await sendOpRepo.create(pendingOp);

    await service.rollback(pendingOp.id, 'Reclaimed by user');

    expect(repositories.transactionCount).toBe(1);
    expect(remote.reclaim).not.toHaveBeenCalled();
    const stored = await sendOpRepo.getById(pendingOp.id);
    expect(stored?.state).toBe('rolled_back');
    expect(stored?.revision).toBe(3);
    expect(stored?.error).toBe('Reclaimed by user');
  });

  it.each([
    { memo: 'hello', expected: 'hello' },
    { memo: '  padded memo  ', expected: 'padded memo' },
    { memo: '   ', expected: undefined },
  ])('returns, persists, and emits the normalized memo "$memo"', async ({ memo, expected }) => {
    const prepared = await prepareExact();
    let eventToken: Token | undefined;
    eventBus.on('send:pending', ({ token }) => {
      eventToken = token;
    });

    const result = await service.execute(prepared, { memo });

    expect(result.token.memo).toBe(expected);
    expect(eventToken).toEqual(result.token);
    const stored = await sendOpRepo.getById(prepared.id);
    expect(stored && 'token' in stored ? stored.token : undefined).toEqual(result.token);
  });

  it('rechecks mint trust inside preparation after asynchronous preflight', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('trust-input', 10)]);
    const intent = await service.init(mintUrl, unitAmount(10));
    loadSeed.mockImplementationOnce(async () => {
      await repositories.mintRepository.setMintTrusted(mintUrl, false);
      return new Uint8Array(64).fill(1);
    });
    await expect(service.prepare(intent)).rejects.toThrow('not trusted');
    expect(await sendOpRepo.getById(intent.id)).toBeNull();
    expect(
      (await proofRepo.getProofBySecret(mintUrl, 'trust-input'))?.usedByOperationId,
    ).toBeUndefined();
  });

  it('fetches stale metadata outside transactions and publishes only the committed snapshot', async () => {
    const mint = await repositories.mintRepository.getMintByUrl(mintUrl);
    await repositories.mintRepository.updateMint({ ...mint, updatedAt: 0 });
    await proofRepo.saveProofs(mintUrl, [makeProof('metadata-input', 10)]);
    metadataRemote.fetchMintMetadata.mockImplementation(async () => {
      expect(repositories.transactionOpen).toBe(false);
      return {
        mintUrl,
        mintInfo: testMintInfo,
        keysets: await repositories.keysetRepository.getKeysetsByMintUrl(mintUrl),
        observedAt: Math.floor(Date.now() / 1000),
      };
    });
    const observedCommitted = Promise.withResolvers<number>();
    let active: boolean | undefined;
    eventBus.on('mint:metadata-refreshed', () => {
      active = repositories.transactionOpen;
      observedCommitted.resolve(
        repositories.mintRepository.getMintByUrl(mintUrl).then((mint) => mint.updatedAt),
      );
    });
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    expect(prepared.state).toBe('prepared');
    expect(active).toBe(false);
    expect(await observedCommitted.promise).toBeGreaterThan(0);
    expect(repositories.transactionCount).toBe(2);
    expect(metadataRemote.fetchMintMetadata).toHaveBeenCalledTimes(1);
  });

  it('retains an independently committed metadata refresh when Send preparation fails', async () => {
    const mint = await repositories.mintRepository.getMintByUrl(mintUrl);
    await repositories.mintRepository.updateMint({ ...mint, updatedAt: 0 });
    await proofRepo.saveProofs(mintUrl, [makeProof('refresh-before-failure', 10)]);
    metadataRemote.fetchMintMetadata.mockImplementation(async () => ({
      mintUrl,
      mintInfo: { ...testMintInfo, name: 'Independent refresh' },
      keysets: await repositories.keysetRepository.getKeysetsByMintUrl(mintUrl),
      observedAt: Math.floor(Date.now() / 1000),
    }));
    loadSeed.mockImplementationOnce(async () => {
      await repositories.mintRepository.setMintTrusted(mintUrl, false);
      return new Uint8Array(64).fill(1);
    });
    const intent = await service.init(mintUrl, unitAmount(10));
    await expect(service.prepare(intent)).rejects.toThrow('not trusted');
    expect((await repositories.mintRepository.getMintByUrl(mintUrl)).mintInfo.name).toBe(
      'Independent refresh',
    );
    expect(await sendOpRepo.getById(intent.id)).toBeNull();
    expect(
      (await proofRepo.getProofBySecret(mintUrl, 'refresh-before-failure'))?.usedByOperationId,
    ).toBeUndefined();
    expect(repositories.transactionCount).toBe(2);
  });

  it('commits the reclaim plan before mint I/O and publishes the complete terminal result', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('reclaim-input', 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    const pending = await service.execute(prepared);
    remote.reclaim.mockImplementation(async (inputs, outputData) => {
      expect(repositories.transactionOpen).toBe(false);
      const stored = await sendOpRepo.getById(prepared.id);
      expect(stored?.state).toBe('rolling_back');
      expect(stored?.reclaimData?.outputData).toEqual(outputData);
      expect(inputs.map((proof) => proof.secret)).toEqual(['reclaim-input']);
      return deserializeOutputData(outputData).keep.map((output) => ({
        id: output.blindedMessage.id,
        amount: output.blindedMessage.amount,
        secret: new TextDecoder().decode(output.secret),
        C: 'reclaimed-signature',
      }));
    });
    const observed = Promise.withResolvers<unknown>();
    let active: boolean | undefined;
    eventBus.on('send:rolled-back', ({ operationId }) => {
      active = repositories.transactionOpen;
      observed.resolve(
        Promise.all([
          sendOpRepo.getById(operationId),
          proofRepo.getProofBySecret(mintUrl, 'reclaim-input'),
          proofRepo.getAvailableProofs(mintUrl),
        ]).then(([operation, input, available]) => ({
          state: operation?.state,
          owner: input?.usedByOperationId,
          available: available.length > 0,
        })),
      );
    });
    await service.rollback(pending.operation.id);
    expect(active).toBe(false);
    expect(await observed.promise).toEqual({
      state: 'rolled_back',
      owner: undefined,
      available: true,
    });
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(repositories.transactionCount).toBe(4);
  });

  const reclaimOutputs = (outputData: Parameters<typeof deserializeOutputData>[0]) =>
    deserializeOutputData(outputData).keep.map((output) => ({
      id: output.blindedMessage.id,
      amount: output.blindedMessage.amount,
      secret: new TextDecoder().decode(output.secret),
      C: 'reclaimed-signature',
    }));

  const reportStates = (state: 'UNSPENT' | 'PENDING' | 'SPENT') =>
    remote.checkProofStates.mockImplementation(async (proofs) =>
      proofs.map((proof) => ({ Y: `Y-${proof.secret}`, state, witness: null })),
    );

  /** A Send whose reclaim request is stored and whose mint call failed. */
  async function interruptedReclaim(inputSecret: string) {
    await proofRepo.saveProofs(mintUrl, [makeProof(inputSecret, 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    await service.execute(prepared);
    remote.reclaim.mockRejectedValueOnce(new Error('connection lost'));
    await expect(service.rollback(prepared.id)).rejects.toThrow('connection lost');
    expect((await sendOpRepo.getById(prepared.id))?.state).toBe('rolling_back');
    return prepared.id;
  }

  /** A Send in the shape a release without stored reclaim requests left behind. */
  async function rollingBackWithoutRequest(inputSecret: string) {
    await proofRepo.saveProofs(mintUrl, [makeProof(inputSecret, 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    await service.execute(prepared);
    const pending = (await sendOpRepo.getById(prepared.id))!;
    await sendOpRepo.update({
      ...pending,
      state: 'rolling_back',
      revision: 0,
      reclaimData: undefined,
    } as SendOperation);
    return prepared.id;
  }

  it('leaves an interrupted reclaim in place when the proof-state response is incomplete', async () => {
    const id = await interruptedReclaim('reclaim-incomplete-states');
    const before = (await sendOpRepo.getById(id))?.reclaimData;
    await buildService().recoverPendingOperations();
    const stored = await sendOpRepo.getById(id);
    expect(stored?.state).toBe('rolling_back');
    expect(stored?.reclaimData).toEqual(before);
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Send reclaim outcome remains ambiguous'),
      expect.objectContaining({ operationId: id }),
    );
  });

  it('replays the stored reclaim request during recovery when the token proofs are unspent', async () => {
    const id = await interruptedReclaim('reclaim-replay');
    reportStates('UNSPENT');
    remote.reclaim.mockImplementation(async (_inputs, outputData) => reclaimOutputs(outputData));
    const rolledBack: string[] = [];
    eventBus.on('send:rolled-back', ({ operationId }) => {
      rolledBack.push(operationId);
    });
    await buildService().recoverPendingOperations();
    expect((await sendOpRepo.getById(id))?.state).toBe('rolled_back');
    expect(remote.reclaim).toHaveBeenCalledTimes(2);
    expect(remote.reclaim.mock.calls[1]![1]).toEqual(remote.reclaim.mock.calls[0]![1]);
    expect((await proofRepo.getAvailableProofs(mintUrl)).length).toBeGreaterThan(0);
    expect(rolledBack).toEqual([id]);
  });

  it('completes the reclaim during recovery from restored outputs', async () => {
    const id = await interruptedReclaim('reclaim-restored');
    reportStates('SPENT');
    remote.restoreOutputs.mockImplementation(async (outputData) => reclaimOutputs(outputData));
    await buildService().recoverPendingOperations();
    expect((await sendOpRepo.getById(id))?.state).toBe('rolled_back');
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(remote.restoreOutputs).toHaveBeenCalledWith(expect.anything(), {
      requireComplete: true,
    });
    expect((await proofRepo.getAvailableProofs(mintUrl)).length).toBeGreaterThan(0);
  });

  it('finalizes the Send during recovery when the recipient claimed the token', async () => {
    const id = await interruptedReclaim('reclaim-claimed');
    reportStates('SPENT');
    const finalized: string[] = [];
    eventBus.on('send:finalized', ({ operationId }) => {
      finalized.push(operationId);
    });
    await buildService().recoverPendingOperations();
    const stored = await sendOpRepo.getById(id);
    expect(stored?.state).toBe('finalized');
    expect(stored?.reclaimData).toBeUndefined();
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(finalized).toEqual([id]);
    expect(await proofRepo.getAvailableProofs(mintUrl)).toHaveLength(0);
  });

  it('keeps the reclaim request when recovery finds pending proof states', async () => {
    const id = await interruptedReclaim('reclaim-pending-states');
    const before = (await sendOpRepo.getById(id))?.reclaimData;
    reportStates('PENDING');
    await buildService().recoverPendingOperations();
    const stored = await sendOpRepo.getById(id);
    expect(stored?.state).toBe('rolling_back');
    expect(stored?.reclaimData).toEqual(before);
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(remote.restoreOutputs).not.toHaveBeenCalled();
  });

  it('does not read a failed Restore as a claimed token', async () => {
    const id = await interruptedReclaim('reclaim-restore-fails');
    reportStates('SPENT');
    remote.restoreOutputs.mockRejectedValue(new Error('restore unavailable'));
    await buildService().recoverPendingOperations();
    expect((await sendOpRepo.getById(id))?.state).toBe('rolling_back');
    expect(logger.error).toHaveBeenCalledWith(
      'Error recovering rolling_back operation',
      expect.objectContaining({ operationId: id, error: 'restore unavailable' }),
    );
  });

  it('restarts a reclaim that has no stored request when the token proofs are unspent', async () => {
    const id = await rollingBackWithoutRequest('reclaim-no-request-unspent');
    reportStates('UNSPENT');
    remote.reclaim.mockImplementation(async (_inputs, outputData) => reclaimOutputs(outputData));
    await buildService().recoverPendingOperations();
    expect((await sendOpRepo.getById(id))?.state).toBe('rolled_back');
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect((await proofRepo.getAvailableProofs(mintUrl)).length).toBeGreaterThan(0);
  });

  it('keeps warning about a reclaim that has no stored request when the token proofs are spent', async () => {
    const id = await rollingBackWithoutRequest('reclaim-no-request-spent');
    reportStates('SPENT');
    await buildService().recoverPendingOperations();
    expect((await sendOpRepo.getById(id))?.state).toBe('rolling_back');
    expect(remote.reclaim).not.toHaveBeenCalled();
    expect(remote.restoreOutputs).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Manual recovery via seed restore may be needed'),
      expect.objectContaining({ operationId: id }),
    );
  });

  it('finalizes the Send and rejects with the mint error when a reclaim finds the token claimed', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('reclaim-inline-claimed', 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    await service.execute(prepared);
    remote.reclaim.mockRejectedValueOnce(new Error('Token already spent'));
    reportStates('SPENT');
    const finalized: string[] = [];
    eventBus.on('send:finalized', ({ operationId }) => {
      finalized.push(operationId);
    });
    await expect(service.rollback(prepared.id)).rejects.toThrow('Token already spent');
    expect((await sendOpRepo.getById(prepared.id))?.state).toBe('finalized');
    expect(finalized).toEqual([prepared.id]);
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
  });

  it('completes a reclaim whose mint response was lost', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('reclaim-inline-lost-response', 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    await service.execute(prepared);
    remote.reclaim.mockRejectedValueOnce(new Error('connection lost'));
    reportStates('SPENT');
    remote.restoreOutputs.mockImplementation(async (outputData) => reclaimOutputs(outputData));
    await service.rollback(prepared.id);
    expect((await sendOpRepo.getById(prepared.id))?.state).toBe('rolled_back');
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect((await proofRepo.getAvailableProofs(mintUrl)).length).toBeGreaterThan(0);
  });

  it('completes a reclaim whose result could not be committed', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('reclaim-inline-failed-commit', 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    await service.execute(prepared);
    const withTransaction = repositories.withTransaction.bind(repositories);
    let failNextTransaction = false;
    repositories.withTransaction = (work) => {
      if (!failNextTransaction) return withTransaction(work);
      failNextTransaction = false;
      return Promise.reject(new Error('storage unavailable'));
    };
    remote.reclaim.mockImplementationOnce(async (_inputs, outputData) => {
      failNextTransaction = true;
      return reclaimOutputs(outputData);
    });
    reportStates('SPENT');
    remote.restoreOutputs.mockImplementation(async (outputData) => reclaimOutputs(outputData));
    const rolledBack: string[] = [];
    eventBus.on('send:rolled-back', ({ operationId }) => {
      rolledBack.push(operationId);
    });

    await service.rollback(prepared.id);

    const stored = await sendOpRepo.getById(prepared.id);
    expect(stored?.state).toBe('rolled_back');
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(remote.restoreOutputs).toHaveBeenCalledTimes(1);
    expect((await proofRepo.getAvailableProofs(mintUrl)).map((proof) => proof.secret)).toEqual(
      reclaimOutputs(stored!.reclaimData!.outputData).map((proof) => proof.secret),
    );
    expect(rolledBack).toEqual([prepared.id]);
  });

  it('sends a failed reclaim request once more when the token proofs are still unspent', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('reclaim-inline-replay', 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    await service.execute(prepared);
    remote.reclaim.mockRejectedValueOnce(new Error('connection lost'));
    remote.reclaim.mockImplementation(async (_inputs, outputData) => reclaimOutputs(outputData));
    reportStates('UNSPENT');

    await service.rollback(prepared.id);

    expect((await sendOpRepo.getById(prepared.id))?.state).toBe('rolled_back');
    expect(remote.reclaim).toHaveBeenCalledTimes(2);
    expect(remote.reclaim.mock.calls[1]![1]).toEqual(remote.reclaim.mock.calls[0]![1]);
  });

  it('does not send a reclaim request again after the mint definitively rejected it', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('reclaim-inline-rejected', 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    await service.execute(prepared);
    remote.reclaim.mockRejectedValue(new MintOperationError(12002, 'Keyset is inactive'));
    reportStates('UNSPENT');

    await expect(service.rollback(prepared.id)).rejects.toThrow('Keyset is inactive');

    const stored = await sendOpRepo.getById(prepared.id);
    expect(stored?.state).toBe('rolling_back');
    expect(stored?.reclaimData).toBeDefined();
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(remote.checkProofStates).toHaveBeenCalledTimes(1);
  });

  it('still finalizes a claimed Send when the mint definitively rejected the reclaim', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('reclaim-inline-rejected-claimed', 10)]);
    const prepared = await service.prepare(await service.init(mintUrl, unitAmount(10)));
    await service.execute(prepared);
    remote.reclaim.mockRejectedValue(new MintOperationError(12002, 'Keyset is inactive'));
    reportStates('SPENT');

    await expect(service.rollback(prepared.id)).rejects.toThrow('Keyset is inactive');

    expect((await sendOpRepo.getById(prepared.id))?.state).toBe('finalized');
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
  });

  it('settles a reclaim from outputs the wallet already stores without asking the mint', async () => {
    const id = await interruptedReclaim('reclaim-outputs-stored');
    const outputs = reclaimOutputs((await sendOpRepo.getById(id))!.reclaimData!.outputData);
    // A Restore imported the reclaim outputs, and the wallet has spent them since.
    await proofRepo.saveProofs(
      mintUrl,
      outputs.map((proof) => ({ ...proof, mintUrl, unit: 'sat', state: 'spent' }) as CoreProof),
    );
    remote.checkProofStates.mockClear();
    const saved: string[] = [];
    eventBus.on('proofs:saved', ({ proofs }) => {
      saved.push(...proofs.map((proof) => proof.secret));
    });

    await buildService().recoverPendingOperations();

    expect((await sendOpRepo.getById(id))?.state).toBe('rolled_back');
    expect(remote.checkProofStates).not.toHaveBeenCalled();
    expect(remote.restoreOutputs).not.toHaveBeenCalled();
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([]);
    for (const output of outputs) {
      expect((await proofRepo.getProofBySecret(mintUrl, output.secret))?.state).toBe('spent');
    }
    const input = await proofRepo.getProofBySecret(mintUrl, 'reclaim-outputs-stored');
    expect(input?.state).toBe('spent');
    expect(input?.usedByOperationId).toBeUndefined();
  });

  it('does not let another Coco Session replace a restarted reclaim request', async () => {
    const id = await rollingBackWithoutRequest('reclaim-no-request-race');
    reportStates('UNSPENT');
    // While this Session waits on the mint, another one restarts the reclaim and stores a request.
    const other = buildService();
    let raced = false;
    remote.checkProofStates.mockImplementation(async (proofs) => {
      if (!raced) {
        raced = true;
        remote.reclaim.mockRejectedValueOnce(new Error('connection lost'));
        await other.recoverPendingOperations();
      }
      return proofs.map((proof) => ({ Y: `Y-${proof.secret}`, state: 'UNSPENT', witness: null }));
    });

    await service.recoverPendingOperations();

    const stored = await sendOpRepo.getById(id);
    expect(stored?.state).toBe('rolling_back');
    expect(stored?.reclaimData?.outputData).toEqual(remote.reclaim.mock.calls[0]![1]);
    expect(remote.reclaim).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Error recovering rolling_back operation',
      expect.objectContaining({ operationId: id, error: expect.stringContaining('conflict') }),
    );
  });

  it('cancels the prepared operation and releases proofs when one-shot send() hits OutputKeysetInactiveError', async () => {
    await proofRepo.saveProofs(mintUrl, [makeProof('one-shot-input', 100)]);
    const stored = (await repositories.keysetRepository.getKeysetById(mintUrl, keysetId))!;
    const retirement = Promise.withResolvers<void>();
    eventBus.once('send:prepared', () => {
      retirement.resolve(repositories.keysetRepository.updateKeyset({ ...stored, active: false }));
    });

    await expect(
      service.send(mintUrl, { amount: Amount.from(30), unit: 'sat' }),
    ).rejects.toBeInstanceOf(OutputKeysetInactiveError);
    await retirement.promise;

    expect(await sendOpRepo.getByState('prepared')).toEqual([]);
    expect((await sendOpRepo.getByState('rolled_back')).length).toBe(1);
    const proof = await proofRepo.getProofBySecret(mintUrl, 'one-shot-input');
    expect(proof?.state).toBe('ready');
    expect(proof?.usedByOperationId).toBeUndefined();
  });
});
