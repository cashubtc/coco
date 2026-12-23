#!/usr/bin/env bun
// This exercises CDK directly. Coco's keyset admission policy must not affect fixture readiness.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

import {
  AuthManager,
  JSONInt,
  Keyset,
  OutputData,
  Wallet,
  assertV3PointSecret,
  isValidSecpPubkey,
  pointFromHexG2,
  sumProofs,
  type GetInfoResponse,
  type GetKeysResponse,
  type GetKeysetsResponse,
  type MintKeyset,
  type Proof,
  type SerializedBlindedSignature,
} from '@cashu/cashu-ts';

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    'mint-url': { type: 'string' },
    unit: { type: 'string', default: 'sat' },
    mode: { type: 'string', default: 'v3-only' },
    'rotate-container': { type: 'string' },
  },
});
const url = values['mint-url']?.replace(/\/+$/, '') ?? '';
const { unit, mode } = values;
const container = values['rotate-container'];
const amount = 8;

async function get<T>(path: string, headers?: Record<string, string>): Promise<T> {
  const response = await fetch(url + path, {
    headers,
    signal: AbortSignal.timeout(3000),
    redirect: 'error',
  });
  assert.equal(response.status, 200, `GET ${path} returned HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

async function waitForMint() {
  const deadline = Date.now() + 30_000;
  while (true) {
    try {
      return await Promise.all([
        get<GetInfoResponse>('/v1/info'),
        get<GetKeysetsResponse>('/v1/keysets'),
      ]);
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await Bun.sleep(200);
    }
  }
}

function activeKeyset(keysets: MintKeyset[], target: string, version: '01' | '02') {
  const active = keysets.filter((k) => k.unit === target && k.active === true);
  assert(active.length === 1 && active[0], `Expected a single active keyset for ${target}`);
  const [keyset] = active;
  assert(
    keyset.id.startsWith(version) && /^[0-9a-f]{66}$/.test(keyset.id),
    `No active ${version} keyset for ${target} (found ${keyset.id})`,
  );
  return keyset;
}

async function checkKeys(keyset: MintKeyset) {
  const { id, unit: target, input_fee_ppk = 0 } = keyset;
  const prefix = target === 'auth' ? '/v1/auth/blind' : '/v1';
  const { keysets } = await get<GetKeysResponse>(`${prefix}/keys/${id}`);
  const keys = keysets.find((k) => k.id === id && k.unit === target)?.keys;
  assert(keys && Object.keys(keys).length > 0, `Missing denomination keys for ${target}`);
  assert(Keyset.verifyKeysetId({ ...keyset, keys }), `Keyset ID does not match keys for ${target}`);
  for (const key of Object.values(keys)) {
    assert(/^[0-9a-f]{192}$/.test(key), 'Expected a compressed 96-byte G2 key');
    pointFromHexG2(key);
  }
  const expectedFee = target === 'sat' ? 100 : 0;
  assert.equal(input_fee_ppk, expectedFee, `Unexpected input fee for ${target}`);
  console.log(
    `${target} active ${id}, ${input_fee_ppk} ppk, ${Object.keys(keys).length} G2 keys verified`,
  );
}

// The SDK's v3 unblinder drops any DLEQ field. Check the mint's response before that happens.
async function checkIssuance(...args: Parameters<typeof fetch>) {
  const response = await fetch(...args);
  if (response.ok && /\/v1\/(mint\/bolt11|swap)$/.test(response.url)) {
    const { signatures } = (await response.clone().json()) as {
      signatures: SerializedBlindedSignature[];
    };
    assert(signatures.length > 0, 'Missing blind signatures');
    for (const sig of signatures) {
      assert(/^[0-9a-f]{96}$/.test(sig.C_) && sig.dleq === undefined, 'Invalid v3 blind signature');
    }
  }
  return response;
}
checkIssuance.preconnect = fetch.preconnect;

function post(path: string, body: string, headers: Record<string, string>) {
  return fetch(url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
}

async function expectRejection(response: Response, code: number, label: string) {
  assert(
    response.status >= 400 && response.status < 500,
    `${label} expected HTTP 4xx and ${code}, got HTTP ${response.status}`,
  );
  const error = (await response.json()) as { code?: number };
  assert.equal(error.code, code, `${label} expected ${code}, got ${error.code}`);
  console.log(`${label} rejected (HTTP ${response.status}, Cashu ${code})`);
}

async function mintEight(wallet: Wallet, auth?: AuthManager) {
  const { pubkey, privkey } = await wallet.createQuoteLockKey({ random: true });
  let quote = await wallet.createMintQuoteBolt11(amount, pubkey);
  assert(quote.pubkey === pubkey, 'Mint did not lock the quote to the requested pubkey');
  const deadline = Date.now() + 15_000;
  while (quote.state !== 'PAID') {
    assert(Date.now() < deadline, 'FakeWallet quote did not settle');
    await Bun.sleep(200);
    if (auth) {
      // CDK advertises the GET route without /<id> or a wildcard. rc.15 matches it
      // literally. Sign the actual path and let the SDK normalize the paid quote.
      const path = `/v1/mint/quote/bolt11/${quote.quote}`;
      const bat = await auth.getBlindAuthToken({ method: 'GET', path });
      quote = await wallet.mint.checkMintQuoteBolt11(quote.quote, {
        customRequest: () => get(path, { 'Blind-auth': bat }),
      });
    } else {
      quote = await wallet.checkMintQuoteBolt11(quote);
    }
  }
  const proofs = await wallet.mintProofsBolt11(
    amount,
    quote,
    { privkey },
    {
      type: 'random',
      denominations: [amount],
    },
  );
  assert(
    proofs.length === 1 &&
      proofs[0]?.id === wallet.getKeyset().id &&
      proofs[0].amount.equals(amount),
    'Expected one 8-unit proof on the selected keyset',
  );
  return proofs;
}

async function checkProofs(wallet: Wallet, proofs: Proof[], expected: number) {
  assert(proofs.length > 0 && sumProofs(proofs).equals(expected), 'Unexpected output value');
  for (const proof of proofs) {
    assert.equal(proof.id, wallet.getKeyset().id, 'Wrong output keyset');
    assertV3PointSecret(proof.secret);
    assert(
      /^[0-9a-f]{96}$/.test(proof.C) && proof.dleq === undefined,
      'Invalid v3 signature shape',
    );
  }
  const { valid } = await wallet.verifyMintSignatures(proofs);
  assert.equal(valid.length, proofs.length, 'BLS pairing verification failed');
}

async function checkInputState(wallet: Wallet, proofs: Proof[], expected: 'SPENT' | 'UNSPENT') {
  const states = await wallet.checkProofsStates(proofs);
  assert(
    states.length === proofs.length && states.every((s) => s.state === expected),
    `Expected every swap input to be ${expected}`,
  );
}

async function checkSwap(wallet: Wallet, auth?: AuthManager, legacy: Proof[] = []) {
  const first = await mintEight(wallet, auth);
  await checkProofs(wallet, first, amount);
  const net = amount - wallet.getFeesForProofs(first).toNumber();
  await checkProofs(wallet, await wallet.receive(first), net);
  await checkInputState(wallet, first, 'SPENT');
  console.log(
    `Locked mint and signed swap verified (${amount} → ${net} ${unit}), including BLS pairings`,
  );

  // On a rotated mint, spend an inactive 01 input alongside the fresh 02 input.
  const fresh = await mintEight(wallet, auth);
  await checkProofs(wallet, fresh, amount);
  const proofs = [...legacy, ...fresh];
  const preview = await wallet.prepareSwapToReceive(proofs);
  assert(preview.keepOutputs?.length, 'Missing swap outputs');
  const path = '/v1/swap';
  const outputs = preview.keepOutputs.map((o) => o.blindedMessage);
  for (const witness of [undefined, JSON.stringify({ signatures: ['00'.repeat(64)] })]) {
    // Only send wire fields. In particular spend_info.k is private to the wallet.
    const inputs = proofs.map(({ amount, id, secret, C }) => ({
      amount,
      id,
      secret,
      C,
      witness: id.startsWith('02') ? witness : undefined,
    }));
    const body = JSONInt.stringify({ inputs, outputs })!;
    const headers: Record<string, string> = {};
    if (auth) headers['Blind-auth'] = await auth.getBlindAuthToken({ method: 'POST', path, body });
    await expectRejection(
      await post(path, body, headers),
      20008,
      witness ? 'Bad signature' : 'Unsigned swap',
    );
    await checkInputState(wallet, proofs, 'UNSPENT');
  }

  const signed = await wallet.signSwapPreview(preview);
  assert(
    signed.inputs.find((p) => p.id.startsWith('02'))?.witness,
    'SDK did not produce a swap witness',
  );
  const { keep } = await wallet.completeSwap(signed);
  const expected = sumProofs(proofs).subtract(wallet.getFeesForProofs(proofs)).toNumber();
  await checkProofs(wallet, keep, expected);
  await checkInputState(wallet, proofs, 'SPENT');
  console.log('Inputs remained UNSPENT after each rejection and became SPENT with a valid witness');
  if (legacy.length) console.log(`Redeemed mixed 01 + 02 inputs into ${expected} ${unit} on 02`);
}

async function login() {
  const { keysets } = await get<GetKeysetsResponse>('/v1/auth/blind/keysets');
  const keyset = activeKeyset(keysets, 'auth', '02');
  await checkKeys(keyset);

  const keycloak = process.env.AUTH_TEST_KEYCLOAK_URL ?? 'http://localhost:8080';
  const response = await fetch(`${keycloak}/realms/cashu/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: process.env.AUTH_TEST_CLIENT_ID ?? 'cashu-client',
      username: process.env.AUTH_TEST_USERNAME ?? 'test@test.com',
      password: process.env.AUTH_TEST_PASSWORD ?? 'testtest',
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  assert(response.ok, `Keycloak returned HTTP ${response.status}`);
  const { access_token } = (await response.json()) as { access_token?: string };
  assert(access_token, 'Missing Keycloak access token');
  const auth = new AuthManager(url, { desiredPoolSize: 10 });
  auth.setCAT(access_token);
  await auth.ensure(1);
  assert.equal(auth.activeAuthKeysetId, keyset.id, 'Wrong BAT keyset');
  return auth;
}

async function checkBinding(wallet: Wallet, auth: AuthManager) {
  const path = '/v1/restore';
  const outputs = OutputData.createRandomData(1, wallet.getKeyset()).map((o) => o.blindedMessage);
  const body = JSONInt.stringify({ outputs })!;
  const headers = { 'Blind-auth': await auth.getBlindAuthToken({ method: 'POST', path, body }) };
  // Mutate before the first successful use. A spent BAT would fail even without request binding.
  await expectRejection(await post(path + '?changed=1', body, headers), 31002, 'Changed BAT query');
  await expectRejection(await post(path, body + ' ', headers), 31002, 'Changed BAT body');
  const response = await post(path, body, headers);
  assert.equal(response.status, 200, 'Original BAT request failed');
  assert(
    Array.isArray(((await response.json()) as { outputs: unknown }).outputs),
    'Invalid restore response',
  );
  console.log('Original BAT request accepted');
}

function rotate(target: string) {
  execFileSync(`${import.meta.dir}/rotate.sh`, {
    env: { ...process.env, MINT_CONTAINER: container, CUSTOM_UNIT: target },
    stdio: 'inherit',
  });
}

async function verify() {
  assert(url, 'Specify --mint-url URL');
  assert(['v3-only', 'mixed', 'v3-auth'].includes(mode), 'Expected --mode v3-only|mixed|v3-auth');
  assert(!container || mode !== 'v3-only', 'Rotation requires mixed or v3-auth mode');
  let [info, { keysets }] = await waitForMint();

  if (container && mode === 'v3-auth') rotate('auth');
  const auth = mode === 'v3-auth' ? await login() : undefined;
  let previous: MintKeyset | undefined;
  let legacy: Proof[] | undefined;
  if (container) {
    previous = activeKeyset(keysets, unit, '01');
    const before = new Wallet(url, { unit, keysetId: previous.id, authProvider: auth });
    await before.loadMint();
    assert.equal(before.getKeyset().id, previous.id, 'Wrong keyset before rotation');
    legacy = await mintEight(before, auth);
    console.log(`Minted ${unit} on active ${previous.id} before rotation`);
    rotate(unit);
    [info, { keysets }] = await waitForMint();
  }
  const active = activeKeyset(keysets, unit, '02');
  if (mode === 'mixed' || container) {
    assert(
      keysets.some(
        (k) =>
          k.unit === unit &&
          k.active === false &&
          (previous ? k.id === previous.id : /^01[0-9a-f]{64}$/.test(k.id)),
      ),
      'Missing retired 01 keyset',
    );
  }
  assert(isValidSecpPubkey(info.pubkey), 'Missing or invalid mint identity');
  assert(info.nuts['10']?.supported === true, 'Mint does not support NUT-10');
  await checkKeys(active);
  const wallet = new Wallet(url, {
    unit,
    keysetId: active.id,
    authProvider: auth,
    requestFetch: checkIssuance,
  });
  await wallet.loadMint();
  assert.equal(wallet.getKeyset().id, active.id, 'Wallet did not select the active 02 keyset');

  if (mode !== 'mixed') {
    const headers: Record<string, string> = {};
    if (auth) headers['Clear-auth'] = auth.getCAT()!;
    const response = await post('/v1/mint/quote/bolt11', JSON.stringify({ amount, unit }), headers);
    await expectRejection(response, 20009, 'Unlocked quote');
  }
  if (auth) await checkBinding(wallet, auth);
  await checkSwap(wallet, auth, legacy);
}

try {
  await verify();
} catch (error) {
  console.error(`V3 mint probe failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
