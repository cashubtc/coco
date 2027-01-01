import { initializeCoco } from '../../Manager.ts';
import type { Repositories } from '../../repositories';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function localUrl(name: string) {
  const url = new URL(required(name));
  if (!['localhost', '127.0.0.1'].includes(url.hostname))
    throw new Error(`${name} must point to a disposable local fixture`);
  return url.origin;
}

export const authMintUrl = () => localUrl('MINT_URL');

/** Only the local auth runner's disposable Keycloak realm is used in this suite. */
export async function acquireTokens() {
  const keycloak = localUrl('AUTH_TEST_KEYCLOAK_URL');
  const response = await fetch(`${keycloak}/realms/cashu/protocol/openid-connect/token`, {
    method: 'POST',
    redirect: 'error',
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: required('AUTH_TEST_CLIENT_ID'),
      username: required('AUTH_TEST_USERNAME'),
      password: required('AUTH_TEST_PASSWORD'),
      scope: 'openid offline_access',
    }),
  });
  if (!response.ok) throw new Error(`Keycloak token request failed (${response.status})`);
  return response.json() as Promise<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  }>;
}

export async function openAuthWallet(repo: Repositories, seed: Uint8Array) {
  await repo.init();
  return initializeCoco({
    repo,
    seedGetter: async () => seed,
    watchers: {
      mintOperationWatcher: { disabled: true },
      proofStateWatcher: { disabled: true },
      meltQuoteWatcher: { disabled: true },
    },
    processors: {
      mintOperationProcessor: { disabled: true },
      mintSwapOperationProcessor: { disabled: true },
      meltSettlementProcessor: { disabled: true },
    },
  });
}
