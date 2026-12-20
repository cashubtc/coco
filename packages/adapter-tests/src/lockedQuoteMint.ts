import { deriveKeysetId, HttpResponseError } from '@cashu/cashu-ts';
import type { Manager } from '@cashu/coco-core';
import type { Repositories } from '@cashu/coco-core/adapter';

// The adapter suites also run in browsers. Share one scoped fetch handler across overlapping
// allocations, leaving all requests outside the fixture mint with the original transport.
export const lockedQuoteMintUrl = 'https://keypair-allocation.invalid';
const keys = { '1': '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' };
const keyset = { id: deriveKeysetId(keys, { unit: 'sat' }), unit: 'sat', active: true };
let active = 0;
let originalFetch: typeof fetch;

export async function withLockedQuoteMint<T>(work: () => Promise<T>): Promise<T> {
  if (active++ === 0) {
    originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (...args: Parameters<typeof fetch>) => {
      const [input, init] = args;
      const endpoint = input instanceof Request ? input.url : String(input);
      if (!endpoint.startsWith(lockedQuoteMintUrl + '/')) return originalFetch(...args);
      const path = endpoint.slice(lockedQuoteMintUrl.length);
      switch (path) {
        case '/v1/info':
          return Response.json({
            name: 'Keypair allocation mint',
            version: 'test',
            pubkey: keys['1'],
            nuts: {
              '4': { methods: [{ method: 'bolt11', unit: 'sat' }], disabled: false },
              '5': { methods: [], disabled: false },
              '20': { supported: true },
            },
          });
        case '/v1/keysets':
          return Response.json({ keysets: [keyset] });
        case '/v1/keys':
        case `/v1/keys/${keyset.id}`:
          return Response.json({ keysets: [{ ...keyset, keys }] });
        case '/v1/mint/quote/bolt11': {
          // The key must already be durable when the mint receives it. Decline the quote so
          // unrelated quote writes cannot contend with another root's allocation transaction.
          const { pubkey } = JSON.parse(String(init?.body));
          return Response.json({ detail: pubkey }, { status: 403 });
        }
        default:
          throw new Error(`Unexpected keypair fixture request: ${path}`);
      }
    }, originalFetch);
  }
  try {
    return await work();
  } finally {
    if (--active === 0) globalThis.fetch = originalFetch;
  }
}

export async function allocateLockedQuoteKey(manager: Manager, repositories: Repositories) {
  try {
    await withLockedQuoteMint(() =>
      manager.quotes.mint.create({
        mintUrl: lockedQuoteMintUrl,
        method: 'bolt11',
        amount: 1,
        locked: true,
      }),
    );
  } catch (error) {
    if (!(error instanceof HttpResponseError) || error.status !== 403) throw error;
    const key = await repositories.keyRingRepository.getPersistedKeyPair(
      error.message,
      'nut20_mint_quote',
    );
    if (!key) throw new Error('Mint received an unpersisted quote key', { cause: error });
    return key;
  }
  throw new Error('Fixture mint unexpectedly accepted a quote');
}
