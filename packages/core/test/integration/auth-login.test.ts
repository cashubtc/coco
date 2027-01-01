import { expect, it } from 'bun:test';
import { MemoryRepositories } from '../../repositories/memory';
import { acquireTokens, authMintUrl, openAuthWallet } from '../fixtures/AuthMint.ts';

const mintUrl = authMintUrl();

it('Auth Login persists through disposal and restore, and logout disconnects the provider', async () => {
  const repo = new MemoryRepositories();
  const seed = crypto.getRandomValues(new Uint8Array(64));
  const tokens = await acquireTokens();
  let manager = await openAuthWallet(repo, seed);
  try {
    const session = await manager.auth.login(mintUrl, tokens);
    expect(session.accessToken === tokens.access_token).toBe(true);
    expect(session.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(await manager.auth.hasSession(mintUrl)).toBe(true);
    const provider = manager.auth.getAuthProvider(mintUrl)!;
    expect(provider.getCAT() === tokens.access_token).toBe(true);

    await manager.dispose();
    await expect(provider.ensure!(1)).rejects.toThrow('closed');
    manager = await openAuthWallet(repo, seed);
    expect(await manager.auth.restore(mintUrl)).toBe(true);
    const restored = manager.auth.getAuthProvider(mintUrl)!;
    expect(restored.getCAT() === tokens.access_token).toBe(true);

    await manager.auth.logout(mintUrl);
    expect(await manager.auth.hasSession(mintUrl)).toBe(false);
    expect(manager.auth.getAuthProvider(mintUrl) === undefined).toBe(true);
    await expect(restored.ensure!(1)).rejects.toThrow('no longer active');
    expect(await manager.auth.restore(mintUrl)).toBe(false);
  } finally {
    await manager.dispose();
  }
});
