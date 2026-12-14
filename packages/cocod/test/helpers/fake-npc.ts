import { PaymentRequest } from '@cashu/cashu-ts';
import { verifyEvent, type Event } from 'nostr-tools';

import { startTcpTestServer } from './tcp.js';

/** Only the external NPC service is simulated. */
export function startFakeNpc() {
  const quotes: Array<{
    mintUrl: string;
    quoteId: string;
    paidAt: number;
    expiresAt: number;
    amount: number;
  }> = [];
  let quoteReads = 0;
  let name: string | undefined;
  let pubkey: string | undefined;
  let failInfo = false;
  let beforeInfo: (() => Promise<void>) | undefined;
  const usernames: string[] = [];
  const token = crypto.randomUUID();
  const paymentRequest = new PaymentRequest({
    transport: [],
    id: 'npc-username',
    amount: 21,
    unit: 'sat',
    mints: ['https://mint.example.com'],
  }).toEncodedRequest();
  const server = startTcpTestServer({
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/api/v2/auth/nip98' && request.method === 'GET') {
        const header = request.headers.get('authorization');
        if (!header?.startsWith('Nostr ')) return new Response(null, { status: 401 });
        const event = JSON.parse(Buffer.from(header.slice(6), 'base64').toString()) as Event;
        if (
          !verifyEvent(event) ||
          event.kind !== 27235 ||
          !event.tags.some(([key, value]) => key === 'u' && value === request.url) ||
          !event.tags.some(([key, value]) => key === 'method' && value === 'GET')
        ) {
          return new Response(null, { status: 401 });
        }
        pubkey = event.pubkey;
        return Response.json({ data: { token } });
      }
      if (request.headers.get('authorization') !== `Bearer ${token}`) {
        return new Response(null, { status: 401 });
      }
      if (path === '/api/v2/wallet/quotes' && request.method === 'GET') {
        quoteReads++;
        return Response.json({ data: { quotes }, metadata: { total: quotes.length } });
      }
      if (path === '/api/v2/user/info' && request.method === 'GET') {
        await beforeInfo?.();
        return failInfo
          ? Response.json({ message: 'NPC unavailable' }, { status: 503 })
          : Response.json({ data: { user: { name, pubkey } } });
      }
      if (path === '/api/v2/user/username' && request.method === 'POST') {
        const { username } = (await request.json()) as { username: string };
        usernames.push(username);
        if (username === 'paid-name') {
          return Response.json(
            { message: 'Payment required' },
            { status: 402, headers: { 'X-Cashu': paymentRequest } },
          );
        }
        if (username === 'unavailable') {
          return Response.json({ message: 'Username unavailable' }, { status: 409 });
        }
        name = username;
        return Response.json({ data: {} });
      }
      return new Response(null, { status: 404 });
    },
  });
  return {
    url: server.url.origin,
    get quoteReads() {
      return quoteReads;
    },
    payQuote(mintUrl: string) {
      const paidAt = Math.floor(Date.now() / 1000);
      quotes.push({
        mintUrl,
        quoteId: crypto.randomUUID(),
        amount: 1,
        paidAt,
        expiresAt: paidAt + 600,
      });
    },
    usernames,
    holdInfo: () => {
      const reached = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      beforeInfo = () => {
        beforeInfo = undefined;
        reached.resolve();
        return released.promise;
      };
      return { started: reached.promise, release: released.resolve };
    },
    failInfo: () => {
      failInfo = true;
    },
    stop: () => server.stop(true),
  };
}
