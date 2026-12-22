import { Amount, Mint, OutputData, Wallet } from '@cashu/cashu-ts';
import { describe, expect, it } from 'bun:test';
import {
  v3Id,
  v3Keys,
  v3Proofs,
  v3Seed,
  v3Signature,
  verifiesV3Swap,
} from '../../../adapter-tests/src/fixtures/v3.ts';
import type { MintRequestFn } from '../../infra/MintRequestProvider.ts';
import { restoreOutputProofs } from '../../infra/ProofRestore.ts';
import { ProofValidationError } from '../../models/Error.ts';
import { applyReceiveResult } from '../../operations/receive/ReceiveTransitions.ts';
import { sameToken } from '../../operations/send/SendValidation.ts';
import { assertOutputProofs } from '../../proofs/OutputProofs.ts';
import { MemoryRepositories } from '../../repositories/memory/MemoryRepositories.ts';
import { RepositoryCoreTransactionRunner } from '../../transactions/CoreTransaction.ts';
import type { CoreProof } from '../../types.ts';
import { deserializeOutput, serializeOutput, serializeOutputData } from '../../utils.ts';
import { parseRequestBody } from '../fixtures/MintRequestBody.ts';
import { makeOutputDataCreator } from '../fixtures/OutputDataCreator.ts';

const mintUrl = 'https://mint.test';
const keyset = {
  id: v3Id,
  mintUrl,
  unit: 'sat',
  keypairs: v3Keys.keys,
  active: true,
  feePpk: 0,
  updatedAt: 1,
};
const input = { mintUrl, unit: 'sat', seed: v3Seed, activeKeys: v3Keys, policy: { allowV3: true } };
const amount = Amount.from(8);

describe('v3 Output Allocation', () => {
  it('retains the independent spending keys for keep, send and blank change in counter order', async () => {
    const repos = new MemoryRepositories();
    await repos.keysetRepository.addKeyset(keyset);
    const runner = new RepositoryCoreTransactionRunner(repos);
    const outputs = await runner.run(async (tx) => {
      const first = await tx.outputs.allocate({ ...input, keepAmount: amount, sendAmount: amount });
      const blank = await tx.outputs.allocateBlank({ ...input, amount: Amount.from(4) });
      return [...first.outputData.keep, ...first.outputData.send, ...blank.outputData.keep];
    });
    expect(outputs.map((o) => deserializeOutput(o).spendInfo?.k)).toEqual([
      v3Proofs().bearer.spend_info.k,
      'a2ac179175fc3bb7c8cf05542193017a0d33b3316ea5d8a97777c7660d2a55b6',
      'fec1f9c77a85ea144b6ea2ecd90a61a226855b4ed692a7e8c7db7afb600f7205',
      '1aa7018e67ac4655d3d6dd120a2c715adb6bcd6b54dbf90a685ae452916edb61',
    ]);
    expect((await repos.counterRepository.getCounter(mintUrl, v3Id))?.counter).toBe(4);
  });

  it('snapshots fixed send disclosures and a custom creator supplying only the private key', async () => {
    const repos = new MemoryRepositories();
    await repos.keysetRepository.addKeyset(keyset);
    const creator = makeOutputDataCreator({
      createDeterministicData: (value, seed, counter, keys) => {
        const output = OutputData.createSingleDeterministicData(value, seed, counter, keys.id);
        output.spendInfo = undefined;
        return [output];
      },
    });
    const { script, bearer } = v3Proofs();
    const fixed = OutputData.createSingleNutrootData(script.secret, 8, v3Id);
    fixed.spendInfo = script.spend_info;
    const runner = new RepositoryCoreTransactionRunner(repos, creator);
    const { outputData, counter } = await runner.run((tx) =>
      tx.outputs.allocate({
        ...input,
        keepAmount: amount,
        sendAmount: amount,
        fixedSendOutputs: [fixed],
      }),
    );
    fixed.spendInfo.tree!.pop();
    expect(deserializeOutput(outputData.keep[0]!).spendInfo).toEqual(bearer.spend_info);
    expect(deserializeOutput(outputData.send[0]!).spendInfo).toEqual(v3Proofs().script.spend_info);
    expect(counter?.counter).toBe(1);
  });

  const missingKeySources: Array<OutputData['spendInfo']> = [undefined, {}, { tree: ['no key'] }];
  it.each(missingKeySources)(
    'refuses to commit positions for a custom output missing a key source (%o)',
    async (spendInfo) => {
      const repos = new MemoryRepositories();
      await repos.keysetRepository.addKeyset(keyset);
      const creator = makeOutputDataCreator({
        createSingleDeterministicData: (value, seed, counter, id) => {
          const output = OutputData.createSingleDeterministicData(value, seed, counter, id);
          output.spendInfo = spendInfo;
          output.secretKey = undefined;
          return output;
        },
      });
      const runner = new RepositoryCoreTransactionRunner(repos, creator);
      await expect(
        runner.run((tx) => tx.outputs.allocateBlank({ ...input, amount })),
      ).rejects.toThrow(ProofValidationError);
      expect(await repos.counterRepository.getCounter(mintUrl, v3Id)).toBeNull();
    },
  );

  it('uses the saved key to unblind a NUT-09 result and sends only blinded messages and Ys', async () => {
    const output = OutputData.createSingleDeterministicData(amount, v3Seed, 0, v3Id);
    const plan = JSON.parse(JSON.stringify(serializeOutputData({ keep: [output], send: [] })));
    const bodies: unknown[] = [];
    const request: MintRequestFn = async <T>(options: Parameters<MintRequestFn>[0]) => {
      const body = parseRequestBody(options.requestBody)!;
      bodies.push(body);
      if (options.endpoint.endsWith('/restore')) {
        return { outputs: body.outputs, signatures: [v3Signature(output.blindedMessage.B_)] } as T;
      }
      if (options.endpoint.endsWith('/checkstate')) {
        return { states: (body.Ys as string[]).map((Y) => ({ Y, state: 'UNSPENT' })) } as T;
      }
      throw new Error('Unexpected mint endpoint');
    };
    const wallet = new Wallet(new Mint(mintUrl, { customRequest: request }));
    const [proof] = await restoreOutputProofs(wallet, [keyset], 'sat', plan, {
      requireComplete: true,
    });
    expect(bodies).toHaveLength(2);
    expect(JSON.stringify(bodies)).not.toContain('spend');
    expect(JSON.stringify(bodies)).not.toContain(v3Proofs().bearer.spend_info.k);
    expect(await verifiesV3Swap(proof!)).toBe(true);
  });

  it('keeps Receive executing if its result loses the persisted spending key', async () => {
    const repos = new MemoryRepositories();
    const runner = new RepositoryCoreTransactionRunner(repos);
    const output = OutputData.createSingleDeterministicData(amount, v3Seed, 0, v3Id);
    const { spend_info, ...stripped } = v3Proofs().bearer;
    const operationId = 'receive';
    await repos.receiveOperationRepository.create({
      id: operationId,
      mintUrl,
      unit: 'sat',
      state: 'executing',
      createdAt: 1,
      updatedAt: 2,
      inputProofs: [v3Proofs().receiver],
      amount,
      fee: Amount.zero(),
      outputData: serializeOutputData({ keep: [output], send: [] }),
    });
    const proof = { ...stripped, createdByOperationId: operationId };
    const apply = (candidate: CoreProof) =>
      runner.run((tx) =>
        tx.perform(applyReceiveResult, { operationId, proofs: [candidate], updatedAt: 3 }),
      );
    await expect(apply(proof)).rejects.toThrow(ProofValidationError);
    expect((await repos.receiveOperationRepository.getById(operationId))?.state).toBe('executing');
    expect(await repos.proofRepository.getAllReadyProofs()).toHaveLength(0);
    const result = await apply({ ...proof, spend_info });
    expect(result?.savedProofs[0]?.spend_info).toEqual(spend_info);
  });

  it('keeps a Melt pre-swap proof inflight if its key differs from the committed plan', async () => {
    const repos = new MemoryRepositories();
    const runner = new RepositoryCoreTransactionRunner(repos);
    const { spend_info, ...proof } = v3Proofs().bearer;
    const operationId = 'melt';
    await repos.proofRepository.saveProofs(mintUrl, [
      { ...proof, state: 'inflight', createdByOperationId: operationId },
    ]);
    const outputs = [{ secret: proof.secret, id: v3Id, amount, spendInfo: spend_info }];
    await expect(
      runner.run((tx) =>
        tx.proofs.releaseMeltSendUnsubmitted({
          operationId,
          mintUrl,
          unit: 'sat',
          secrets: [proof.secret],
          outputs,
        }),
      ),
    ).rejects.toThrow(ProofValidationError);
    expect((await repos.proofRepository.getProofBySecret(mintUrl, proof.secret))?.state).toBe(
      'inflight',
    );
  });

  it('compares the complete disclosure in allocated outputs and Send tokens independent of object key order', () => {
    const { script } = v3Proofs();
    const { spend_info, ...stripped } = script;
    const reordered = {
      ...script,
      spend_info: { tree: spend_info.tree, u: spend_info.u, K: spend_info.K },
    };
    const changed = { ...script, spend_info: { ...spend_info, tree: ['different'] } };
    const output = OutputData.createSingleNutrootData(script.secret, 8, v3Id);
    output.spendInfo = spend_info;
    const outputData = { keep: [], send: [serializeOutput(output)] };
    const validate = (proof: typeof stripped) =>
      assertOutputProofs({
        mintUrl,
        unit: 'sat',
        outputData,
        kind: 'send',
        state: 'inflight',
        proofs: [{ ...proof, state: 'inflight' }],
      });
    const token = { mint: mintUrl, unit: 'sat', proofs: [script] };
    validate(reordered);
    expect(sameToken(token, { ...token, proofs: [reordered] })).toBe(true);
    for (const proof of [stripped, changed]) {
      expect(() => validate(proof)).toThrow(ProofValidationError);
      expect(sameToken(token, { ...token, proofs: [proof] })).toBe(false);
    }
  });
});
