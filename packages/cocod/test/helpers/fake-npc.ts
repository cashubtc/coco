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
  const token = crypto.randomUUID();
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
        return Response.json({ data: { token } });
      }
      if (request.headers.get('authorization') !== `Bearer ${token}`) {
        return new Response(null, { status: 401 });
      }
      if (path === '/api/v2/wallet/quotes' && request.method === 'GET') {
        quoteReads++;
        return Response.json({ data: { quotes }, metadata: { total: quotes.length } });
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
    stop: () => server.stop(true),
  };
}
