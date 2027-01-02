import {
  Amount,
  createBlindSignature,
  createBlindSignatureBls,
  createNewMintKeys,
  isBlsKeyset,
  pointFromHex,
  pointFromHexG1,
  serializeMintKeys,
  schnorrVerifyDigest,
  verifyMintQuoteSignature,
} from '@cashu/cashu-ts';
import { bytesToHex } from '@noble/curves/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { computeYHexForProofs, type ProofStateInput } from '../../utils.ts';
import { v3BatchMintTranscript } from './V3MintTranscript.ts';

type Method = 'bolt11' | 'bolt12' | 'onchain';
type WireOutput = { id: string; amount: number; B_: string };
type WireSignature = { id: string; amount: number; C_: string };

export interface FakeMintQuote {
  quote: string;
  method: Method;
  unit: string;
  request: string;
  /** Fixed amount for BOLT11 (and optionally BOLT12); undefined for reusable amountless quotes. */
  amount?: number;
  amountPaid: number;
  amountIssued: number;
  pubkey?: string;
  expiry: number;
}

export interface BatchMintRequestBody {
  quotes: string[];
  quote_amounts: number[];
  outputs: WireOutput[];
  signatures?: Array<string | null>;
}

/**
 * How the fake mint answers the next NUT-29 batch mint request:
 * - `issue`: validate, issue and return signatures;
 * - `issue-then-drop`: issue, then fail the transport before the response arrives;
 * - `network`: fail the transport without reaching the mint;
 * - `server`: HTTP 500 without processing;
 * - `short`: issue but return one signature too few (invalid success);
 * - `unsupported`: HTTP 404 without a NUT code, as from a mint without the endpoint;
 * - `unparseable` / `wrong-shape`: HTTP 200 with a non-JSON body / without `signatures`;
 * - `unauthorized` / `rate-limited`: HTTP 401 / 429 without processing;
 * - `{ code }`: reject with a NUT error code without issuing;
 * - `{ issueAfter }`: lose the connection while issuance waits for a controlled commit signal.
 */
export type BatchMintBehavior =
  | 'issue'
  | 'issue-then-drop'
  | 'network'
  | 'server'
  | 'short'
  | 'unsupported'
  | 'unparseable'
  | 'wrong-shape'
  | 'unauthorized'
  | 'rate-limited'
  | { code: number; detail?: string }
  | { issueAfter: Promise<void> };

export type RestoreBehavior = 'all' | 'none' | 'partial' | 'unavailable';

const keysetSeed = (unit: string) => new Uint8Array(32).fill(unit === 'sat' ? 7 : 9);

/** A NUT-00 error the mint answers a request with, without processing it. */
export type MintRejection = { code: number; detail?: string };

/**
 * In-process HTTP mint for Batch Mint tests. It implements the NUT-04/09/20/29 endpoints Coco uses
 * with real blind signatures and NUT-20 signature verification, and records every request. Swaps
 * (NUT-03) sign the requested outputs without checking the inputs, so tests that need a swap can
 * script its rejection.
 */
export class FakeBatchMint {
  readonly keysets: Array<{
    unit: string;
    keys: ReturnType<typeof createNewMintKeys>;
    active: boolean;
    feePpk?: number;
  }> = ['sat', 'usd'].map((unit) => {
    const keys = createNewMintKeys(10, keysetSeed(unit), { unit });
    return { unit, keys, active: true };
  });
  readonly quotes = new Map<string, FakeMintQuote>();
  readonly signed = new Map<string, { id: string; amount: number; C_: string }>();
  readonly requests: Array<{ path: string; body?: unknown }> = [];
  readonly batchRequests: BatchMintRequestBody[] = [];
  readonly batchBehaviors: BatchMintBehavior[] = [];
  restoreBehavior: RestoreBehavior = 'all';
  quoteCheckBehavior: 'ok' | 'unavailable' = 'ok';
  /** Corrupt Restore at the HTTP boundary, preserving the real parser and recovery checks. */
  restoreResponse?: (response: { outputs: WireOutput[]; signatures: WireSignature[] }) => unknown;
  /** The state `/v1/checkstate` reports for a proof this mint has not seen spent in a swap. */
  restoredProofState: 'UNSPENT' | 'PENDING' | 'SPENT' = 'UNSPENT';
  /** The Ys of swap inputs, which `/v1/checkstate` reports as spent. */
  private readonly spentYs = new Set<string>();
  onBatchReceived?: () => void;
  onMintReceived?: () => Promise<void> | void;
  onMintIssued?: () => Promise<void> | void;
  onQuoteChecked?: () => Promise<void> | void;
  private pendingIssuance?: Promise<unknown>;
  /** `legacy` verifies NUT-20 signatures as mints that predate the amended message do. */
  quoteSignatureFormat: 'amended' | 'legacy' = 'amended';
  nut29: { max_batch_size?: number; methods?: Method[] } | null = {
    max_batch_size: 3,
    methods: ['bolt11', 'bolt12', 'onchain'],
  };
  /** Called after a batch request is issued but before its response is returned. */
  onBatchIssued?: () => Promise<void> | void;
  /** Rejections for the next swaps, in order. A swap with none queued signs its outputs. */
  readonly swapRejections: MintRejection[] = [];
  /** How many of the next swaps sign their outputs and then lose the response. */
  droppedSwapResponses = 0;
  /** Rejections for the next single-quote mint requests, in order. */
  readonly mintRejections: MintRejection[] = [];
  /** How many single-quote requests issue proofs and then lose the response. */
  droppedMintResponses = 0;
  /** Direct, exact-input BOLT11 settlement for a stored test quote. */
  meltResponse?: { quote: string; request: string; amount: number; expiry: number };
  /** Rejections for the next restore requests, in order. */
  readonly restoreRejections: MintRejection[] = [];
  /** Rejections for the next proof-state check requests, in order. */
  readonly checkstateRejections: MintRejection[] = [];
  /** Further `/v1/keysets` entries the mint advertises without serving keys for them. */
  readonly advertisedKeysets: Array<{
    id: string;
    unit: string;
    active: boolean;
    input_fee_ppk: number;
  }> = [];
  /** Whether the mint advertises NUT-20 quote locking. */
  nut20 = true;
  createQuoteResponse?: (quote: Record<string, unknown>) => Response | Promise<Response>;
  checkQuoteResponse?: (quote: Record<string, unknown>) => Response | undefined;
  checkQuoteBatchResponse?: (quotes: Record<string, unknown>[]) => Response | undefined;
  private createdQuotes = 0;

  private originalFetch?: typeof fetch;

  constructor(readonly mintUrl = 'https://batch-mint.test') {}

  install(): void {
    this.originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
      this.handle(String(input), init)) as typeof fetch;
  }

  uninstall(): void {
    if (this.originalFetch) globalThis.fetch = this.originalFetch;
  }

  keysetId(unit = 'sat'): string {
    return this.keysets.find((keyset) => keyset.unit === unit && keyset.active)!.keys.keysetId;
  }

  rotateSatKeyset(): void {
    this.keysets.find((keyset) => keyset.unit === 'sat' && keyset.active)!.active = false;
    const keys = createNewMintKeys(10, new Uint8Array(32).fill(this.keysets.length), {
      unit: 'sat',
    });
    this.keysets.push({ unit: 'sat', keys, active: true });
  }

  addQuote(
    quote: Omit<FakeMintQuote, 'request' | 'expiry' | 'amountIssued'> & {
      amountIssued?: number;
    },
  ): FakeMintQuote {
    const stored: FakeMintQuote = {
      amountIssued: 0,
      ...quote,
      request: `${quote.method}-request-${quote.quote}`,
      expiry: Math.floor(Date.now() / 1000) + 3600,
    };
    this.quotes.set(stored.quote, stored);
    return stored;
  }

  /** Wire quote response, as the mint returns it from its quote endpoints. */
  quoteResponse(quoteId: string): Record<string, unknown> {
    const quote = this.quotes.get(quoteId);
    if (!quote) throw new Error(`unknown quote ${quoteId}`);
    const base = {
      quote: quote.quote,
      method: quote.method,
      request: quote.request,
      unit: quote.unit,
      expiry: quote.expiry,
      amount_paid: quote.amountPaid,
      amount_issued: quote.amountIssued,
      updated_at: null,
    };
    if (quote.method === 'bolt11') {
      return {
        ...base,
        amount: quote.amount,
        state: quote.amountPaid === 0 ? 'UNPAID' : quote.amountIssued > 0 ? 'ISSUED' : 'PAID',
        ...(quote.pubkey ? { pubkey: quote.pubkey } : {}),
      };
    }
    return {
      ...base,
      pubkey: quote.pubkey,
      ...(quote.method === 'bolt12' ? { amount: quote.amount ?? null } : {}),
    };
  }

  private async handle(url: string, init?: RequestInit): Promise<Response> {
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({ path, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    const error = (code: number, detail: string) => json({ code, detail }, 400);

    if (path === '/v1/info') return json(this.info());
    if (path === '/v1/keysets')
      return json({
        keysets: [
          ...this.keysets.map(({ unit, keys, active, feePpk }) => ({
            id: keys.keysetId,
            unit,
            active,
            input_fee_ppk: feePpk ?? 0,
          })),
          ...this.advertisedKeysets,
        ],
      });
    const keysMatch = path.match(/^\/v1\/keys\/(.+)$/);
    if (keysMatch) {
      const keyset = this.keysets.find(({ keys }) => keys.keysetId === keysMatch[1]);
      return json({
        keysets: keyset
          ? [
              {
                id: keyset.keys.keysetId,
                unit: keyset.unit,
                keys: serializeMintKeys(keyset.keys.pubKeys),
              },
            ]
          : [],
      });
    }
    const checkMatch = path.match(/^\/v1\/mint\/quote\/(\w+)\/check$/);
    if (checkMatch) {
      if (this.quoteCheckBehavior === 'unavailable') return json({ error: 'unavailable' }, 503);
      if (this.nut29?.max_batch_size && body.quotes.length > this.nut29.max_batch_size)
        return error(11017, 'batch too large');
      const quotes = (body.quotes as string[]).map((quoteId) => this.quoteResponse(quoteId));
      await this.onQuoteChecked?.();
      return this.checkQuoteBatchResponse?.(quotes) ?? json(quotes);
    }
    const createMatch = path.match(/^\/v1\/mint\/quote\/(\w+)$/);
    if (createMatch) {
      const created = this.addQuote({
        quote: `created-${++this.createdQuotes}`,
        method: createMatch[1] as Method,
        unit: body.unit,
        amount: body.amount == null ? undefined : Number(body.amount),
        amountPaid: 0,
        ...(body.pubkey ? { pubkey: body.pubkey } : {}),
      });
      // The typed cashu-ts BOLT11 creator checks the invoice amount in the human-readable prefix.
      if (created.method === 'bolt11' && created.unit === 'sat') {
        created.request = `lnbc${created.amount}0n1test`;
      }
      const response = this.quoteResponse(created.quote);
      return this.createQuoteResponse ? this.createQuoteResponse(response) : json(response);
    }
    if (path === '/v1/melt/bolt11' && this.meltResponse && this.meltResponse.quote === body.quote) {
      return json({ ...this.meltResponse, unit: 'sat', state: 'PAID', fee_reserve: 0, change: [] });
    }
    if (path === '/v1/swap') {
      const rejection = this.swapRejections.shift();
      if (rejection) return error(rejection.code, rejection.detail ?? 'rejected');
      if (this.hasInactiveOutput(body.outputs as WireOutput[]))
        return error(12002, 'Keyset is inactive');
      const signatures = this.sign(body.outputs as WireOutput[]);
      for (const Y of computeYHexForProofs(body.inputs as ProofStateInput[])) this.spentYs.add(Y);
      if (this.droppedSwapResponses > 0) {
        this.droppedSwapResponses--;
        throw new TypeError('connection reset');
      }
      return json({ signatures });
    }
    const quoteMatch = path.match(/^\/v1\/mint\/quote\/(\w+)\/(.+)$/);
    if (quoteMatch) {
      if (this.quoteCheckBehavior === 'unavailable') return json({ error: 'unavailable' }, 503);
      const response = this.quoteResponse(quoteMatch[2]!);
      await this.onQuoteChecked?.();
      return this.checkQuoteResponse?.(response) ?? json(response);
    }
    const batchMatch = path.match(/^\/v1\/mint\/(\w+)\/batch$/);
    if (batchMatch) return this.batchMint(batchMatch[1] as Method, body, json, error);
    const mintMatch = path.match(/^\/v1\/mint\/(\w+)$/);
    if (mintMatch) {
      await this.onMintReceived?.();
      const rejection = this.mintRejections.shift();
      if (rejection) return error(rejection.code, rejection.detail ?? 'rejected');
      if (this.hasInactiveOutput(body.outputs as WireOutput[]))
        return error(12002, 'Keyset is inactive');
      const result = this.issue(mintMatch[1] as Method, {
        quotes: [body.quote],
        // Reusable quotes mint the outputs' total, as NUT-04 requests carry no amount for them.
        quote_amounts: [
          Number(
            body.amount ??
              (mintMatch[1] === 'bolt11' ? this.quotes.get(body.quote)?.amount : undefined) ??
              (body.outputs as WireOutput[]).reduce((sum, o) => sum + Number(o.amount), 0),
          ),
        ],
        outputs: body.outputs,
        signatures: [body.signature ?? null],
      });
      if (!('code' in result)) await this.onMintIssued?.();
      if (!('code' in result) && this.droppedMintResponses > 0) {
        this.droppedMintResponses--;
        throw new TypeError('connection reset after issuing proofs');
      }
      return 'code' in result ? error(result.code, result.detail) : json(result);
    }
    if (path === '/v1/restore') {
      const rejection = this.restoreRejections.shift();
      if (rejection) return error(rejection.code, rejection.detail ?? 'rejected');
      if (this.restoreBehavior === 'unavailable') return json({ error: 'unavailable' }, 503);
      let outputs = (body.outputs as WireOutput[]).filter((output) => this.signed.has(output.B_));
      if (this.restoreBehavior === 'none') outputs = [];
      if (this.restoreBehavior === 'partial') outputs = outputs.slice(0, 1);
      const response = {
        outputs,
        signatures: outputs.map((output) => this.signed.get(output.B_)!),
      };
      return json(this.restoreResponse ? this.restoreResponse(response) : response);
    }
    if (path === '/v1/checkstate') {
      const rejection = this.checkstateRejections.shift();
      if (rejection) return error(rejection.code, rejection.detail ?? 'rejected');
      return json({
        states: (body.Ys as string[]).map((Y) => ({
          Y,
          state: this.spentYs.has(Y) ? 'SPENT' : this.restoredProofState,
          witness: null,
        })),
      });
    }
    return json({ error: `unhandled ${path}` }, 404);
  }

  private async batchMint(
    method: Method,
    body: BatchMintRequestBody,
    json: (value: unknown, status?: number) => Response,
    error: (code: number, detail: string) => Response,
  ): Promise<Response> {
    this.batchRequests.push(structuredClone(body));
    this.onBatchReceived?.();
    const behavior = this.batchBehaviors.shift() ?? 'issue';
    if (behavior === 'network') throw new TypeError('fetch failed');
    if (behavior === 'server') return json({ error: 'internal error' }, 500);
    if (behavior === 'unsupported') return json({ detail: 'Not Found' }, 404);
    if (behavior === 'unparseable') return new Response('<html>ok</html>', { status: 200 });
    if (behavior === 'wrong-shape') return json({ promises: [] });
    if (behavior === 'unauthorized') return json({ error: 'unauthorized' }, 401);
    if (behavior === 'rate-limited') return json({ error: 'slow down' }, 429);
    if (typeof behavior === 'object') {
      if ('code' in behavior) return error(behavior.code, behavior.detail ?? 'rejected');
      this.pendingIssuance = behavior.issueAfter.then(() => this.issue(method, body));
      throw new TypeError('connection reset while issuance is processing');
    }
    // Model the mint's serialized writes: a replay waits for the original commit.
    await this.pendingIssuance;
    if (new Set(body.quotes).size !== body.quotes.length) return error(11016, 'duplicate quote');
    if (this.nut29?.max_batch_size && body.quotes.length > this.nut29.max_batch_size)
      return error(11017, 'batch too large');
    const result = this.issue(method, body);
    if ('code' in result) return error(result.code, result.detail);
    await this.onBatchIssued?.();
    if (behavior === 'issue-then-drop') throw new TypeError('connection reset');
    if (behavior === 'short') result.signatures.pop();
    return json(result);
  }

  private hasInactiveOutput(outputs: WireOutput[]): boolean {
    return outputs.some((output) =>
      this.keysets.some((keyset) => keyset.keys.keysetId === output.id && !keyset.active),
    );
  }

  /** Validate the complete request first, then issue atomically. */
  private issue(
    method: Method,
    body: BatchMintRequestBody,
  ):
    | { signatures: Array<{ id: string; amount: number; C_: string }> }
    | {
        code: number;
        detail: string;
      } {
    const amounts = body.quote_amounts.map(Number);
    const v3 = body.outputs.some((o) => isBlsKeyset(o.id));
    if (v3) {
      const members = [];
      for (const [index, quoteId] of body.quotes.entries()) {
        const quote = this.quotes.get(quoteId);
        if (!quote || quote.method !== method) return { code: 20000, detail: 'unknown quote' };
        if (!quote.pubkey) return { code: 20009, detail: 'quote lock required' };
        members.push({
          quoteId,
          lockKey: quote.pubkey,
          draw: amounts[index]!,
          issued: quote.amountIssued,
        });
      }
      const { inputs } = v3BatchMintTranscript(members, body.outputs);
      for (const [index, { inputDigest }] of inputs.entries()) {
        const signature = body.signatures?.[index];
        if (!signature) return { code: 20009, detail: 'quote lock required' };
        if (!schnorrVerifyDigest(signature, inputDigest, members[index]!.lockKey))
          return { code: 20008, detail: 'invalid signature' };
      }
    }
    for (const [index, quoteId] of body.quotes.entries()) {
      const quote = this.quotes.get(quoteId);
      if (!quote || quote.method !== method) return { code: 20000, detail: 'unknown quote' };
      const amount = amounts[index]!;
      if (!v3 && quote.pubkey) {
        const signature = body.signatures?.[index];
        const outputs = body.outputs.map((output) => ({
          ...output,
          amount: Amount.from(output.amount),
        }));
        const valid =
          signature &&
          (this.quoteSignatureFormat === 'legacy'
            ? schnorrVerifyDigest(
                signature,
                sha256(new TextEncoder().encode(quoteId + outputs.map((o) => o.B_).join(''))),
                quote.pubkey,
              )
            : verifyMintQuoteSignature(quote.pubkey, quoteId, outputs, signature));
        if (!valid) return { code: 20008, detail: 'invalid signature' };
      }
      if (quote.method === 'bolt11') {
        if (quote.amountIssued > 0) return { code: 20002, detail: 'already issued' };
        if (quote.amountPaid < quote.amount!) return { code: 20001, detail: 'not paid' };
        if (amount !== quote.amount) return { code: 11012, detail: 'amount mismatch' };
      } else if (quote.amountPaid - quote.amountIssued < amount) {
        return { code: 20001, detail: 'not paid' };
      }
    }
    const total = (body.outputs as WireOutput[]).reduce((sum, o) => sum + Number(o.amount), 0);
    if (total !== amounts.reduce((sum, amount) => sum + amount, 0))
      return { code: 11002, detail: 'unbalanced' };
    if (body.outputs.some((output) => this.signed.has(output.B_)))
      return { code: 10002, detail: 'outputs already signed' };
    for (const [index, quoteId] of body.quotes.entries())
      this.quotes.get(quoteId)!.amountIssued += amounts[index]!;
    return { signatures: this.sign(body.outputs) };
  }

  private sign(outputs: WireOutput[]): WireSignature[] {
    return outputs.map((output) => {
      const keyset = this.keysets.find(({ keys }) => keys.keysetId === output.id)!;
      const privateKey = keyset.keys.privKeys[String(output.amount)]!;
      const signed = isBlsKeyset(output.id)
        ? createBlindSignatureBls(pointFromHexG1(output.B_), privateKey, output.id)
        : createBlindSignature(pointFromHex(output.B_), privateKey, output.id);
      const signature = {
        id: output.id,
        amount: Number(output.amount),
        C_: signed.C_.toHex(true),
      };
      this.signed.set(output.B_, signature);
      return signature;
    });
  }

  private info() {
    const methods = (['bolt11', 'bolt12', 'onchain'] as const).flatMap((method) =>
      ['sat', 'usd'].map((unit) => ({
        method,
        unit,
        min_amount: 1,
        max_amount: 100000,
      })),
    );
    return {
      name: 'Fake Batch Mint',
      pubkey: '02'.padEnd(66, 'a'),
      version: 'fake/1.0.0',
      contact: [],
      nuts: {
        '4': { methods, disabled: false },
        // Melt quotes are not served; Melt tests store their quote and only swap here.
        '5': {
          methods: ['sat', 'usd'].map((unit) => ({ method: 'bolt11', unit })),
          disabled: false,
        },
        '7': { supported: true },
        '9': { supported: true },
        ...(this.nut20 ? { '20': { supported: true } } : {}),
        ...(this.nut29 ? { '29': this.nut29 } : {}),
      },
    };
  }
}

/** A deterministic NUT-20 quote key the Wallet owns or does not own. */
export function quoteKey(fill: number): { secretKey: Uint8Array; publicKeyHex: string } {
  const secretKey = new Uint8Array(32).fill(fill);
  return { secretKey, publicKeyHex: bytesToHex(secp256k1.getPublicKey(secretKey, true)) };
}
