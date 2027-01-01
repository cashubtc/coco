import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { JSONInt, Mint, OutputData, Wallet } from '@cashu/cashu-ts';
import { expect, it } from 'bun:test';
import { SqlStorageRepositories } from '../../../sql-storage/src/repositories.ts';
import { SqliteDb } from '../../../sqlite-bun/src/db.ts';
import type { Manager } from '../../Manager.ts';
import { MintRequestProvider } from '../../infra/MintRequestProvider.ts';
import { MemoryRepositories } from '../../repositories/memory';
import { acquireTokens, authMintUrl, openAuthWallet } from '../fixtures/AuthMint.ts';

const mintUrl = authMintUrl();

const profile = process.env.MINT_PROFILE ?? 'legacy';
const v3 = profile !== 'legacy';

const quoteTest =
  profile === 'v3'
    ? 'Auth BAT checks an imported quote while v3 monetary creation stays gated'
    : 'Auth BAT separates CAT quote creation, single-quote GET and protected issuance';
it(quoteTest, async () => {
  const repo = new MemoryRepositories();
  const manager = await openAuthWallet(repo, crypto.getRandomValues(new Uint8Array(64)));
  try {
    const { keysets } = await manager.mint.addMint(mintUrl, { trusted: true });
    expect(keysets.some((keyset) => keyset.id.startsWith('02'))).toBe(false);
    await manager.auth.login(mintUrl, await acquireTokens());
    const provider = manager.auth.getAuthProvider(mintUrl)!;
    const create = () => manager.quotes.mint.create({ mintUrl, method: 'bolt11', amount: 8 });

    // A v3-only mint has no admitted monetary outputs. Supply a fixture quote to the public
    // import API so the check still goes through Coco's MintAdapter and request provider.
    async function fixtureQuote() {
      await expect(create()).rejects.toThrow('No valid keysets');
      expect((await manager.quotes.mint.listPending()).length).toBe(0);
      expect((await repo.mintOperationRepository.getByMintUrl(mintUrl)).length).toBe(0);
      const wallet = new Wallet(mintUrl, { authProvider: provider });
      await wallet.loadMint();
      const { pubkey } = await wallet.createQuoteLockKey({ random: true });
      const quote = await wallet.createMintQuoteBolt11(8, pubkey);
      return manager.quotes.mint.import({ mintUrl, method: 'bolt11', quote });
    }
    const quote = profile === 'v3' ? await fixtureQuote() : await create();
    expect(manager.auth.getPoolSize(mintUrl)).toBe(0);

    const info = await new Mint(mintUrl).fetchMintInfo();
    const base = '/v1/mint/quote/bolt11';
    expect(info.requiresBlindAuthToken('GET', base)).toBe(true);
    expect(info.requiresBlindAuthToken('GET', `${base}/${quote.quoteId}`)).toBe(false);
    await provider.ensure!(3);
    const pool = (await manager.auth.getSession(mintUrl)).batPool!;
    expect(pool.length).toBeGreaterThanOrEqual(3);
    expect(pool.every((proof) => proof.id.startsWith('02') === v3)).toBe(true);
    let funded = await manager.quotes.mint.refresh(quote);
    expect(manager.auth.getPoolSize(mintUrl)).toBe(pool.length - 1);
    if (profile === 'v3') return;

    for (let i = 0; i < 30 && funded.amountPaid.lessThan(8); i++) {
      await Bun.sleep(200);
      funded = await manager.quotes.mint.refresh(quote);
    }
    expect(funded.amountPaid.toNumber()).toBe(8);
    const pending = await manager.ops.mint.prepare({ quote, amount: 8 });
    await provider.ensure!(2);
    const before = manager.auth.getPoolSize(mintUrl);
    const result = await manager.ops.mint.execute(pending);
    expect(result.state).toBe('finalized');
    // The legacy image rejects the amended NUT-20 signature. rc.15 resubmits with its
    // legacy signature, so both POST attempts must consume separate BATs.
    expect(manager.auth.getPoolSize(mintUrl)).toBe(before - (v3 ? 1 : 2));
    expect((await repo.proofRepository.getAvailableProofs(mintUrl)).length).toBeGreaterThan(0);
  } finally {
    await manager.dispose();
  }
});

// Provider interoperability only. rc.15 Mint.restore bypasses the SDK's auth path.
async function lookupBody() {
  const wallet = new Wallet(mintUrl);
  await wallet.loadMint();
  const outputs = OutputData.createRandomData(1, wallet.getKeyset()).map((o) => o.blindedMessage);
  return JSONInt.stringify({ outputs })! + '\n';
}

it('Auth BAT provider authenticates a manual POST and retries with a fresh proof after SQLite reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auth-bat-'));
  const seed = crypto.getRandomValues(new Uint8Array(64));
  let db: Database | undefined;
  let manager: Manager | undefined;
  const open = async () => {
    db = new Database(join(dir, 'wallet.sqlite'));
    const repo = new SqlStorageRepositories({ database: new SqliteDb({ database: db }) });
    return openAuthWallet(repo, seed);
  };

  // Mount CDK below a path prefix. Lose one successful response after the mint used the BAT.
  let accepted = 0;
  let remainingAtFetch = -1;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const target = url.pathname.slice('/cashu'.length) + url.search;
      const lookup = url.pathname === '/cashu/v1/restore';
      if (lookup) remainingAtFetch = (await manager!.auth.getSession(mounted)).batPool?.length ?? 0;
      const response = await fetch(mintUrl + target, {
        method: request.method,
        headers: request.headers,
        body: request.method === 'POST' ? await request.arrayBuffer() : undefined,
        redirect: 'error',
      });
      if (lookup && response.ok && ++accepted === 1) {
        await response.arrayBuffer();
        return new Response(null, { status: 503 });
      }
      return new Response(await response.arrayBuffer(), {
        status: response.status,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const mounted = `${server.url.origin}/cashu`;
  const request = new MintRequestProvider().getRequestFn(mounted);
  const path = '/v1/restore?item=a%2Fb&item=a+b';
  const method = 'POST';
  try {
    const body = await lookupBody();
    manager = await open();
    await manager.auth.login(mounted, await acquireTokens());
    const provider = manager.auth.getAuthProvider(mounted)!;
    await provider.ensure!(3);
    const pool = (await manager.auth.getSession(mounted)).batPool!;
    expect(pool.length).toBeGreaterThanOrEqual(v3 ? 6 : 3);
    if (v3) expect(pool.every((proof) => !!proof.spend_info?.k)).toBe(true);

    const submit = async (input: { method: 'GET' | 'POST'; path: string; body: string }) => {
      const bat = await manager!.auth.getAuthProvider(mounted)!.getBlindAuthToken(input);
      return request<{ outputs: unknown[] }>({
        method,
        endpoint: mounted + path,
        headers: { 'Blind-auth': bat },
        redirect: 'error',
        requestBody: body,
      });
    };
    // Fail an actual SQLite pool write before the next request can reach the proxy.
    db!.exec(`CREATE TEMP TRIGGER fail_pool BEFORE UPDATE OF batPoolJson ON coco_cashu_auth_sessions
      BEGIN SELECT RAISE(ABORT, 'pool write failed'); END`);
    await expect(submit({ method, path, body })).rejects.toThrow('pool write failed');
    db!.exec('DROP TRIGGER fail_pool');
    expect(remainingAtFetch).toBe(-1);
    expect(manager.auth.getPoolSize(mounted)).toBe(pool.length);
    if (v3) {
      // Only the signed input differs. Each negative control uses a fresh, unspent proof.
      for (const input of [
        { method: 'GET' as const, path, body },
        { method, path: path.replace('restore', 'swap'), body },
        { method, path: path.replace('a+b', 'a%20b'), body },
        { method, path, body: body.trim() },
      ] as const) {
        await expect(submit(input)).rejects.toMatchObject({ code: 31002 });
      }
    }
    const before = manager.auth.getPoolSize(mounted);
    expect(before).toBe(pool.length - (v3 ? 4 : 0));
    await expect(submit({ method, path, body })).rejects.toMatchObject({ status: 503 });
    expect(accepted).toBe(1);
    expect(remainingAtFetch).toBe(before - 1);
    await manager.dispose();
    db!.close();
    manager = await open();
    expect(await manager.auth.restore(mounted)).toBe(true);
    expect(manager.auth.getPoolSize(mounted)).toBe(before - 1);
    const restored = (await manager.auth.getSession(mounted)).batPool!;
    expect(restored.every((proof, index) => proof.secret === pool[index]?.secret)).toBe(true);
    const result = await submit({ method, path, body });
    expect(result.outputs.length).toBe(0);
    expect(accepted).toBe(2);
    expect(remainingAtFetch).toBe(before - 2);

    await Promise.all(Array.from({ length: before - 2 }, () => submit({ method, path, body })));
    expect((await manager.auth.getSession(mounted)).batPool === undefined).toBe(true);
    await submit({ method, path, body });
    expect(remainingAtFetch).toBe(pool.length - 1);
  } finally {
    await server.stop(true);
    await manager?.dispose();
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

if (profile === 'mixed') {
  it('Auth BAT refills from a rotated auth keyset without replacing unused proofs', async () => {
    const manager = await openAuthWallet(
      new MemoryRepositories(),
      crypto.getRandomValues(new Uint8Array(64)),
    );
    const rotateAuth = (version: 'v2' | 'v3') =>
      execFileSync(process.env.MINT_ROTATE_CMD!, [version], {
        env: { ...process.env, CUSTOM_UNIT: 'auth' },
      });
    try {
      rotateAuth('v2');
      await manager.auth.login(mintUrl, await acquireTokens());
      const provider = manager.auth.getAuthProvider(mintUrl)!;
      await provider.ensure!(1);
      const before = (await manager.auth.getSession(mintUrl)).batPool!;
      expect(before.every((proof) => proof.id.startsWith('01'))).toBe(true);
      rotateAuth('v3');
      const path = '/v1/restore';
      const body = await lookupBody();
      const request = new MintRequestProvider().getRequestFn(mintUrl);
      const lookup = async () => {
        const bat = await provider.getBlindAuthToken({ method: 'POST', path, body });
        await request({
          endpoint: mintUrl + path,
          method: 'POST',
          requestBody: body,
          headers: { 'Blind-auth': bat },
        });
      };
      await lookup();
      await provider.ensure!(before.length);
      const after = (await manager.auth.getSession(mintUrl)).batPool!;
      expect(after[0]!.id === before[0]!.id).toBe(true);
      expect(after.at(-1)!.id.startsWith('02')).toBe(true);
      expect(after.at(-1)!.id !== before[0]!.id).toBe(true);
      await lookup();
      expect(manager.auth.getPoolSize(mintUrl)).toBe(after.length - 1);
    } finally {
      await manager.dispose();
    }
  });
}
