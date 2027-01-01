import { Database } from 'bun:sqlite';
import {
  Amount,
  bytesToHex,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  pointFromHex,
  type TokenResponse,
} from '@cashu/cashu-ts';
import { afterEach, expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { Manager } from '../../Manager.ts';
import type { Repositories } from '../../repositories';
import { MemoryRepositories } from '../../repositories/memory';
import { openAuthWallet } from '../fixtures/AuthMint.ts';
import { testMintInfo, testMintKeypairs } from '../fixtures/MintMetadata.ts';
import { mintQuoteFromBolt11Fixture } from '../normalizedMintQuoteFixtures.ts';

const managers: Manager[] = [];
let server: ReturnType<typeof Bun.serve>;
afterEach(async () => {
  await server.stop(true);
  await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
});

const base = '/v1/mint/quote/bolt11';
const bare = { method: 'GET', path: base };
const wildcard = { method: 'GET', path: `${base}/*` };

async function fixture(
  version: unknown,
  endpoints: unknown,
  repo: Repositories = new MemoryRepositories(),
) {
  await repo.init();
  const seed = crypto.getRandomValues(new Uint8Array(64));
  const quote = {
    quote: 'q1',
    request: 'invoice',
    amount: Amount.from(8),
    unit: 'sat',
    state: 'UNPAID' as const,
    expiry: null,
  };
  const keys = { '1': testMintKeypairs['1'] };
  const id = deriveKeysetId(keys, { unit: 'auth' });
  const headers: boolean[] = [];
  const issuer = {
    keysetId: id,
    tokens: async (): Promise<TokenResponse> => ({ access_token: 'renewed', expires_in: 3600 }),
    rejectRefresh: false,
    refreshes: 0,
    refills: 0,
    beforeKeys: async () => {},
    beforeRefill: async () => {},
  };
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      switch (new URL(request.url).pathname) {
        case '/v1/info':
          return Response.json({
            ...testMintInfo,
            version,
            nuts: {
              ...testMintInfo.nuts,
              '21': {
                openid_discovery: server.url.origin + '/discovery',
                client_id: 'test',
                protected_endpoints: [{ method: 'POST', path: '/v1/auth/blind/mint' }],
              },
              '22': { bat_max_mint: 10, protected_endpoints: endpoints },
            },
          });
        case '/discovery':
          return Response.json({ token_endpoint: server.url.origin + '/token' });
        case '/token':
          issuer.refreshes++;
          if (issuer.rejectRefresh)
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
          return Response.json(await issuer.tokens());
        case '/v1/auth/blind/keysets':
          return Response.json({ keysets: [{ id: issuer.keysetId, unit: 'auth', active: true }] });
        case '/v1/auth/blind/keys':
          await issuer.beforeKeys();
          return Response.json({ keysets: [{ id, unit: 'auth', keys }] });
        case '/v1/auth/blind/mint': {
          issuer.refills++;
          if (request.headers.get('Clear-auth') !== 'renewed')
            return Response.json({ code: 30002 }, { status: 401 });
          const { outputs } = (await request.json()) as { outputs: { B_: string }[] };
          // The fixture's amount-one public key is the secp256k1 generator.
          const key = new Uint8Array(32);
          key[31] = 1;
          const signatures = outputs.map(({ B_ }) => {
            const point = pointFromHex(B_);
            const { C_ } = createBlindSignature(point, key, id);
            const { e, s } = createDLEQProof(point, key);
            return {
              id,
              amount: 1,
              C_: C_.toHex(true),
              dleq: { e: bytesToHex(e), s: bytesToHex(s) },
            };
          });
          await issuer.beforeRefill();
          return Response.json({ signatures });
        }
        case `${base}/q1`:
          headers.push(request.headers.has('Blind-auth'));
          return Response.json({ ...quote, amount: 8 });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  const mintUrl = server.url.origin;
  const stored = mintQuoteFromBolt11Fixture(mintUrl, quote);
  await repo.mintQuoteRepository.upsertMintQuote(stored);
  // A pre-v3 session has ordinary bearer proofs and no signing material.
  await repo.authSessionRepository.saveSession({
    mintUrl,
    accessToken: 'test',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    batPool: ['first', 'second'].map((secret) => ({
      id,
      amount: Amount.from(1),
      secret,
      C: 'test',
    })),
  });
  async function open(expected = true) {
    const manager = await openAuthWallet(repo, seed);
    managers.push(manager);
    expect(await manager.auth.restore(mintUrl)).toBe(expected);
    return manager;
  }
  async function expire() {
    const session = await repo.authSessionRepository.getSession(mintUrl);
    await repo.authSessionRepository.saveSession({
      ...session!,
      expiresAt: 0,
      refreshToken: 'refresh',
    });
  }
  return { open, mintUrl, stored, headers, issuer, expire, id };
}

it.each([
  ['other/1', [bare], false],
  ['other/1', [wildcard], true],
  ['other/1', [{ method: 'GET', path: `${base}/q1` }], true],
  [42, [bare], false],
  ['cdk-mintd/0.18.0', undefined, false],
  ['cdk-mintd/0.18.0', {}, false],
  ['cdk-mintd/0.18.0', [null, bare], true],
  ['cdk-mintd/0.18.0', [{ method: 'POST', path: base }], false],
  ['cdk-mintd/0.18.0', [{ method: 'GET', path: '/v1/mint/quote/bolt12' }], false],
  ['cdk-mintd/0.18.0', [bare], true],
] as const)('quote checks match %j %j', async (version, endpoints, protectedGet) => {
  const { open, mintUrl, stored, headers } = await fixture(version, endpoints);
  const manager = await open();
  await manager.quotes.mint.refresh(stored);
  expect(headers).toEqual([protectedGet]);
  expect(manager.auth.getPoolSize(mintUrl)).toBe(protectedGet ? 1 : 2);
});

it('a competing Coco Session cannot release a BAT consumed while its auth keys were loading', async () => {
  const loading = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let first = true;
  const { open, mintUrl, stored, headers, issuer } = await fixture('other/1', [wildcard]);
  issuer.beforeKeys = async () => {
    if (!first) return;
    first = false;
    loading.resolve();
    await resume.promise;
  };
  const slow = await open();
  const fast = await open();
  const pending = slow.quotes.mint.refresh(stored);
  try {
    await loading.promise;
    await fast.quotes.mint.refresh(stored);
  } finally {
    resume.resolve();
  }
  await expect(pending).rejects.toThrow('blind auth pool changed');
  expect(headers.length).toBe(1);
  await slow.quotes.mint.refresh(stored);
  expect(headers.length).toBe(2);
  expect((await fast.auth.getSession(mintUrl)).batPool === undefined).toBe(true);
});

it.each(['beforeKeys', 'beforeRefill'] as const)(
  'clearing the CAT during refill at %s invalidates the pending operation',
  async (step) => {
    const { open, mintUrl, stored, issuer } = await fixture('other/1', [wildcard]);
    const manager = await open();
    // Prime the SDK key cache so the refill must use fresh auth keys.
    await manager.quotes.mint.refresh(stored);
    const provider = manager.auth.getAuthProvider(mintUrl)!;
    provider.setCAT('renewed');
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    issuer[step] = async () => {
      paused.resolve();
      await resume.promise;
    };
    const pending = provider.ensure!(2).then(
      () => 'accepted',
      (error: Error) => error.message,
    );
    await Promise.race([paused.promise, pending]);
    provider.setCAT(undefined);
    resume.resolve();
    expect(await pending).toContain(
      step === 'beforeKeys' ? 'Clear-auth token required' : 'session changed',
    );
    expect(issuer.refills).toBe(step === 'beforeKeys' ? 0 : 1);
    expect((await manager.auth.getSession(mintUrl)).batPool?.length).toBe(1);
    expect(manager.auth.getPoolSize(mintUrl)).toBe(1);
  },
);

it('a caller can retry a cold refill after auth keys rotated between responses', async () => {
  const { open, mintUrl, issuer, id } = await fixture('other/1', [bare]);
  const manager = await open();
  const provider = manager.auth.getAuthProvider(mintUrl)!;
  provider.setCAT('renewed');
  issuer.keysetId = deriveKeysetId({ '1': testMintKeypairs['2'] }, { unit: 'auth' });
  await expect(provider.ensure!(3)).rejects.toThrow();
  expect(issuer.refills).toBe(0);
  issuer.keysetId = id;
  await provider.ensure!(3);
  expect(issuer.refills).toBe(1);
});

it.each(['replacement', 'disposal'])(
  'handles %s during a refill that refreshes the CAT',
  async (action) => {
    const repo = new MemoryRepositories();
    const { open, mintUrl, issuer, expire } = await fixture('other/1', [bare], repo);
    await expire();
    issuer.tokens = async () => ({ access_token: 'initial', expires_in: 10 });
    const manager = await open();
    const provider = manager.auth.getAuthProvider(mintUrl)!;
    const input = { method: 'GET' as const, path: `${base}/q1` };
    // Spend both stored BATs so the next request must refresh and refill with cached keys.
    await provider.getBlindAuthToken(input);
    await provider.getBlindAuthToken(input);
    const refreshing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    issuer.tokens = async () => {
      refreshing.resolve();
      await resume.promise;
      return { access_token: 'renewed', refresh_token: 'rotated', expires_in: 3600 };
    };
    const pending = provider.getBlindAuthToken(input).then(
      () => true,
      () => false,
    );
    await refreshing.promise;
    // Even an identical CAT value must invalidate the previous refresh operation.
    if (action === 'replacement') provider.setCAT('renewed');
    const closing = action === 'disposal' ? manager.dispose() : undefined;
    // Let Manager reach AuthService.dispose while the issuer is paused.
    if (closing) await Bun.sleep(0);
    const closed = provider.getCAT() === undefined;
    resume.resolve();
    expect(closed).toBe(!!closing);
    expect(await pending).toBe(!!closing);
    await (closing ?? manager.dispose());
    expect(issuer.refills).toBe(closing ? 1 : 0);
    const stored = await repo.authSessionRepository.getSession(mintUrl);
    expect(stored?.refreshToken === (closing ? 'rotated' : 'refresh')).toBe(true);
  },
);

it.each(['memory', 'sqlite'])(
  'refreshes an expired CAT before restoring a %s pool',
  async (storage) => {
    const db = storage === 'sqlite' ? new Database(':memory:') : undefined;
    const repo = db
      ? new SqlStorageRepositories({ database: new SqliteDb({ database: db }) })
      : new MemoryRepositories();
    try {
      const { open, issuer, mintUrl, expire } = await fixture('other/1', [bare], repo);
      await expire();

      issuer.rejectRefresh = true;
      const failed = await open(false);
      expect(failed.auth.getAuthProvider(mintUrl)).toBeUndefined();
      expect(await failed.auth.hasSession(mintUrl)).toBe(false);
      await failed.dispose();

      issuer.rejectRefresh = false;
      const manager = await open();
      expect(issuer.refreshes).toBe(2);
      const restored = await manager.auth.getSession(mintUrl);
      expect(restored.refreshToken === 'refresh').toBe(true);
      expect(restored.batPool?.length).toBe(2);
      const provider = manager.auth.getAuthProvider(mintUrl)!;
      db?.exec(`CREATE TEMP TRIGGER fail_write BEFORE UPDATE ON coco_cashu_auth_sessions
      BEGIN SELECT RAISE(ABORT, 'unexpected write'); END`);
      await provider.ensure!(2);
      db?.exec('DROP TRIGGER fail_write');
      await provider.ensure!(3);
      expect(issuer.refills).toBe(1);
      expect((await manager.auth.getSession(mintUrl)).batPool!.length).toBeGreaterThan(2);
      await manager.dispose();
    } finally {
      db?.close();
    }
  },
);
