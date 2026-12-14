import type { LifecycleOperationType } from '@cashu/coco-core';
import { program } from 'commander';

import { loadClientCredential } from './credentials.js';
import {
  balancesSchema,
  executeMeltOperationResponseSchema,
  executeSendOperationResponseSchema,
  healthSchema,
  historyPageSchema,
  historySchema,
  initializeWalletResponseSchema,
  knownMintSchema,
  knownMintsSchema,
  lifecycleStatusSchema,
  meltOperationSchema,
  meltOperationsSchema,
  meltResultSchema,
  meltQuoteSchema,
  mintInformationSchema,
  mintOperationSchema,
  mintQuoteSchema,
  paymentRequestEvaluationSchema,
  processShutdownResponseSchema,
  receiveOperationSchema,
  receiveOperationsSchema,
  parseClientEvent,
  sendOperationSchema,
  sendOperationsSchema,
  sendResultSchema,
  v1ErrorSchema,
  walletRecoveryMaterialResponseSchema,
  type BalancesDocument,
  type CreateMeltQuoteRequest,
  type CreateMintQuoteRequest,
  type ExecuteMeltOperationResponse,
  type ExecuteSendOperationResponse,
  type HealthDocument,
  type HistoryDocument,
  type KnownMintDocument,
  type KnownMintsDocument,
  type MeltOperationDocument,
  type MeltQuoteDocument,
  type MintInformationDocument,
  type MintOperationDocument,
  type MintQuoteDocument,
  type PageDocument,
  type PaymentRequestEvaluationDocument,
  type PrepareMeltOperationRequest,
  type PrepareMintOperationRequest,
  type PrepareSendOperationRequest,
  type ReceiveOperationDocument,
  type RegisterMintRequest,
  type ResourceEventDocument,
  type SendOperationDocument,
  type SendResultDocument,
  type MeltResultDocument,
  type InitializeWalletRequest,
  type InitializeWalletResponseDocument,
  type LifecycleStatusDocument,
  type ProcessShutdownResponseDocument,
  type RuntimeSchema,
  type StartSessionRequest,
  type V1ErrorCode,
  type WalletRecoveryMaterialRequest,
  type WalletRecoveryMaterialResponseDocument,
} from './v1/http.js';
import {
  CLIENT_CREDENTIAL_FILE,
  DEFAULT_CLIENT_URL,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  resolveClientEndpoint,
  type ClientEndpoint,
} from './utils/config.js';

const SESSION_TRANSITION_POLL_INTERVAL_MS = 100;
const HISTORY_WATCH_RECONNECT_DELAY_MS = 1_000;
const HISTORY_WATCH_LIMIT = 256;
export const DEFAULT_SESSION_TRANSITION_TIMEOUT_MS = DEFAULT_SHUTDOWN_TIMEOUT_MS + 5_000;

const OPERATION_SCHEMAS = {
  mint: mintOperationSchema,
  melt: meltOperationSchema,
  send: sendOperationSchema,
  receive: receiveOperationSchema,
};

const PREPARED_SCHEMAS = {
  melt: meltOperationsSchema,
  send: sendOperationsSchema,
  receive: receiveOperationsSchema,
};
const RESULT_SCHEMAS = { send: sendResultSchema, melt: meltResultSchema };
export type ResultOperationType = keyof typeof RESULT_SCHEMAS;
type ResultDocument = SendResultDocument | MeltResultDocument;

const OPERATION_LABELS: Record<LifecycleOperationType, string> = {
  mint: 'Mint',
  melt: 'Melt',
  send: 'Send',
  receive: 'Receive',
};

export type OperationDocument =
  | MintOperationDocument
  | MeltOperationDocument
  | SendOperationDocument
  | ReceiveOperationDocument;

/** Operation families with a cancel command; a Mint Operation has no reservations to release. */
export type CancellableOperationType = Exclude<LifecycleOperationType, 'mint'>;

export interface CommandResponse {
  output?: unknown;
  error?: string;
}

export interface ClientCredentialOptions {
  credentialFile?: string;
  url?: string;
}

export interface DaemonCallOptions extends ClientCredentialOptions {
  method?: 'GET' | 'POST';
  body?: object;
}

export interface SessionTransitionWaitOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface V1Client {
  health(): Promise<HealthDocument>;
  status(): Promise<LifecycleStatusDocument>;
  initializeWallet(input: InitializeWalletRequest): Promise<InitializeWalletResponseDocument>;
  getWalletRecoveryMaterial(
    input: WalletRecoveryMaterialRequest,
  ): Promise<WalletRecoveryMaterialResponseDocument>;
  startSession(input: StartSessionRequest): Promise<LifecycleStatusDocument>;
  stopSession(): Promise<LifecycleStatusDocument>;
  stopProcess(): Promise<ProcessShutdownResponseDocument>;
  balances(): Promise<BalancesDocument>;
  listMints(query?: { trustedOnly?: boolean }): Promise<KnownMintsDocument>;
  registerMint(input: RegisterMintRequest): Promise<KnownMintDocument>;
  getMintInfo(mintUrl: string): Promise<MintInformationDocument>;
  createMintQuote(input: CreateMintQuoteRequest): Promise<MintQuoteDocument>;
  createMeltQuote(input: CreateMeltQuoteRequest): Promise<MeltQuoteDocument>;
  prepareMint(input: PrepareMintOperationRequest): Promise<MintOperationDocument>;
  prepareMelt(input: PrepareMeltOperationRequest): Promise<MeltOperationDocument>;
  executeMelt(operationId: string): Promise<ExecuteMeltOperationResponse>;
  prepareSend(input: PrepareSendOperationRequest): Promise<SendOperationDocument>;
  executeSend(operationId: string): Promise<ExecuteSendOperationResponse>;
  prepareReceive(token: string): Promise<ReceiveOperationDocument>;
  executeReceive(operationId: string): Promise<ReceiveOperationDocument>;
  listPrepared(
    type: CancellableOperationType,
    page: { offset: number; limit: number },
  ): Promise<PageDocument<OperationDocument>>;
  getOperationResult(type: ResultOperationType, operationId: string): Promise<ResultDocument>;
  getOperation(type: LifecycleOperationType, operationId: string): Promise<OperationDocument>;
  cancelOperation(type: CancellableOperationType, operationId: string): Promise<OperationDocument>;
  evaluatePaymentRequest(request: string): Promise<PaymentRequestEvaluationDocument>;
  listHistory(query: { offset: number; limit: number }): Promise<PageDocument<HistoryDocument>>;
  getHistoryEntry(id: string): Promise<HistoryDocument>;
  /**
   * Streams resource events until the stream ends or `signal` aborts. `onOpen` runs once the stream
   * is established, so a client that refetches then cannot miss a later invalidation.
   */
  watchEvents(
    onEvent: (event: ResourceEventDocument) => void | Promise<void>,
    options?: { signal?: AbortSignal; onOpen?: () => void | Promise<void> },
  ): Promise<void>;
}

export class V1ClientError extends Error {
  override readonly name = 'V1ClientError';

  constructor(
    message: string,
    readonly status: number,
    readonly code: V1ErrorCode,
    readonly retryable: boolean,
    readonly details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** A command lost its response during preparation or execution. */
export class OperationCommandError extends Error {
  override readonly name = 'OperationCommandError';
}

export function assertHostLocalOperation(
  operation: string,
  commandUrl = program.opts<{ url?: string }>().url,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const endpoint = resolveClientEndpoint(commandUrl, environment);
  if (endpoint.explicit) {
    throw new Error(
      `cocod ${operation} is host-local and cannot use the explicit Cocod endpoint ${endpoint.url}`,
    );
  }
}

/** Creates one authenticated, typed client for the v1 lifecycle and Wallet resources. */
export function createV1Client(options: ClientCredentialOptions = {}): V1Client {
  const endpoint = configuredClientEndpoint(options.url);
  const credentialFile = options.credentialFile;

  return {
    health: () => requestV1(endpoint, '/health', 'GET', undefined, healthSchema, credentialFile),
    status: () =>
      requestV1(endpoint, '/v1/status', 'GET', undefined, lifecycleStatusSchema, credentialFile),
    initializeWallet: (input) =>
      requestV1(
        endpoint,
        '/v1/admin/wallet/initialize',
        'POST',
        input,
        initializeWalletResponseSchema,
        credentialFile,
      ),
    getWalletRecoveryMaterial: (input) =>
      requestV1(
        endpoint,
        '/v1/admin/wallet/recovery-material',
        'POST',
        input,
        walletRecoveryMaterialResponseSchema,
        credentialFile,
      ),
    startSession: (input) =>
      requestV1(
        endpoint,
        '/v1/admin/session/start',
        'POST',
        input,
        lifecycleStatusSchema,
        credentialFile,
      ),
    stopSession: () =>
      requestV1(
        endpoint,
        '/v1/admin/session/stop',
        'POST',
        {},
        lifecycleStatusSchema,
        credentialFile,
      ),
    stopProcess: () =>
      requestV1(
        endpoint,
        '/v1/admin/process/stop',
        'POST',
        {},
        processShutdownResponseSchema,
        credentialFile,
      ),
    balances: () => get('/v1/balances', balancesSchema),
    listMints: (query = {}) =>
      get(
        withQuery(
          '/v1/mints',
          query.trustedOnly === undefined ? {} : { trustedOnly: `${query.trustedOnly}` },
        ),
        knownMintsSchema,
      ),
    registerMint: (input) => post('/v1/mints', input, knownMintSchema),
    getMintInfo: (mintUrl) => get(withQuery('/v1/mints/info', { mintUrl }), mintInformationSchema),
    createMintQuote: (input) => post('/v1/quotes/mint', input, mintQuoteSchema),
    createMeltQuote: (input) => post('/v1/quotes/melt', input, meltQuoteSchema),
    prepareMint: (input) => post('/v1/operations/mint', input, mintOperationSchema),
    prepareMelt: (input) => post('/v1/operations/melt', input, meltOperationSchema),
    executeMelt: (operationId) =>
      post(
        operationPath('melt', operationId, 'execute'),
        undefined,
        executeMeltOperationResponseSchema,
      ),
    prepareSend: (input) => post('/v1/operations/send', input, sendOperationSchema),
    executeSend: (operationId) =>
      post(
        operationPath('send', operationId, 'execute'),
        undefined,
        executeSendOperationResponseSchema,
      ),
    prepareReceive: (token) => post('/v1/operations/receive', { token }, receiveOperationSchema),
    executeReceive: (operationId) =>
      post(operationPath('receive', operationId, 'execute'), undefined, receiveOperationSchema),
    listPrepared: (type, { offset, limit }) =>
      get<PageDocument<OperationDocument>>(
        withQuery(`/v1/operations/${type}/prepared`, {
          offset: String(offset),
          limit: String(limit),
        }),
        PREPARED_SCHEMAS[type],
      ),
    getOperationResult: (type, operationId) =>
      get<ResultDocument>(operationPath(type, operationId, 'result'), RESULT_SCHEMAS[type]),
    getOperation: (type, operationId) =>
      get<OperationDocument>(operationPath(type, operationId), OPERATION_SCHEMAS[type]),
    cancelOperation: (type, operationId) =>
      post<OperationDocument>(
        operationPath(type, operationId, 'cancel'),
        undefined,
        OPERATION_SCHEMAS[type],
      ),
    evaluatePaymentRequest: (request) =>
      post('/v1/payment-requests/evaluate', { request }, paymentRequestEvaluationSchema),
    listHistory: ({ offset, limit }) =>
      get(withQuery('/v1/history', { offset: `${offset}`, limit: `${limit}` }), historyPageSchema),
    getHistoryEntry: (id) => get(`/v1/history/${encodeURIComponent(id)}`, historySchema),
    watchEvents: (onEvent, options) => watchV1Events(endpoint, credentialFile, onEvent, options),
  };

  function get<T>(path: string, schema: RuntimeSchema<T>): Promise<T> {
    return requestV1(endpoint, path, 'GET', undefined, schema, credentialFile);
  }

  function post<T>(path: string, body: object | undefined, schema: RuntimeSchema<T>): Promise<T> {
    return requestV1(endpoint, path, 'POST', body, schema, credentialFile);
  }
}

function withQuery(path: string, query: Record<string, string>): string {
  const search = new URLSearchParams(query).toString();
  return search ? `${path}?${search}` : path;
}

function operationPath(
  type: LifecycleOperationType,
  operationId: string,
  command?: string,
): string {
  const path = `/v1/operations/${type}/${encodeURIComponent(operationId)}`;
  return command ? `${path}/${command}` : path;
}

/** Creates a BOLT11 Mint Quote and its pending Mint Operation; returns the invoice to pay. */
export async function requestBolt11Receive(
  client: V1Client,
  input: { amount: string; mintUrl?: string },
): Promise<string> {
  const quote = await client.createMintQuote({
    method: 'bolt11',
    amount: input.amount,
    unit: 'sat',
    ...(input.mintUrl !== undefined ? { mintUrl: input.mintUrl } : {}),
  });
  await client.prepareMint({
    mintUrl: quote.mintUrl,
    quoteId: quote.quoteId,
    amount: input.amount,
  });
  return quote.request;
}

/** Prepares and executes a Cashu Send; returns the encoded token. */
export async function sendCashu(
  client: V1Client,
  input: { amount: string; mintUrl?: string },
): Promise<string> {
  const executed = await prepareAndExecute(
    client,
    'send',
    () => client.prepareSend({ ...input, unit: 'sat' }),
    client.executeSend,
  );
  return executed.result.token;
}

/** Prepares and executes a BOLT11 Melt; reports whether the payment settled. */
export async function payBolt11Invoice(
  client: V1Client,
  input: { invoice: string; mintUrl?: string },
): Promise<string> {
  const quote = await client.createMeltQuote({
    method: 'bolt11',
    invoice: input.invoice,
    ...(input.mintUrl !== undefined ? { mintUrl: input.mintUrl } : {}),
  });
  const { operation } = await prepareAndExecute(
    client,
    'melt',
    () => client.prepareMelt({ mintUrl: quote.mintUrl, quoteId: quote.quoteId }),
    client.executeMelt,
  );
  return operation.state === 'finalized'
    ? 'Invoice paid'
    : `Payment ${operation.state}; Melt Operation ${operation.id}`;
}

/** Prepares and executes a Cashu Receive. */
export async function receiveCashu(client: V1Client, token: string): Promise<string> {
  const received = await prepareAndExecute(
    client,
    'receive',
    () => client.prepareReceive(token),
    client.executeReceive,
  );
  // The Operation amount is the token's gross value; the fee is deducted on redemption.
  const fee = BigInt(received.fee ?? '0');
  const netAmount = BigInt(received.amount) - fee;
  return `Received ${netAmount} ${received.unit}${fee > 0n ? ` (fee: ${fee} ${received.unit})` : ''}`;
}

/** Describes an outgoing Payment Request for a person. */
export async function describePaymentRequest(client: V1Client, request: string): Promise<string> {
  const evaluation = await client.evaluatePaymentRequest(request);
  const amount =
    evaluation.amount === undefined
      ? 'an amount you choose'
      : `${evaluation.amount} ${evaluation.unit}`;
  const mints =
    evaluation.allowedMints.length > 0
      ? `from one of ${evaluation.allowedMints.length} Mints`
      : 'from any Mint';
  const payable =
    evaluation.payableMints.length > 0 ? evaluation.payableMints.join('\n') : 'No payable Mint';
  return `Request requires payment of ${amount} ${mints} over ${evaluation.transport.type} transport.\nPayable Mints:\n${payable}`;
}

/** Pays an in-band Payment Request; returns the X-Cashu header carrying the token. */
export async function payPaymentRequest(client: V1Client, request: string): Promise<string> {
  const executed = await prepareAndExecute(
    client,
    'send',
    () => client.prepareSend({ source: { type: 'payment-request', request } }),
    client.executeSend,
  );
  return `X-Cashu: ${executed.result.token}`;
}

/** Never retry a financial command on a lost response. Identify the durable state to inspect. */
async function prepareAndExecute<T>(
  client: V1Client,
  type: CancellableOperationType,
  prepare: () => Promise<{ id: string }>,
  execute: (operationId: string) => Promise<T>,
): Promise<T> {
  let operationId: string;
  try {
    operationId = (await prepare()).id;
  } catch (error) {
    if (error instanceof V1ClientError && (error.status < 500 || error.status === 503)) throw error;
    throw commandError(
      error,
      `Preparation may have succeeded. Check \`cocod operations prepared ${type}\` before retrying.`,
    );
  }
  try {
    return await execute(operationId);
  } catch (error) {
    throw commandError(error, await explainOperation(client, type, operationId));
  }
}

function commandError(error: unknown, recovery: string): Error {
  const reason = error instanceof Error ? error.message : 'Wallet command failed';
  const message = `${reason}. ${recovery}`;
  if (error instanceof V1ClientError) {
    return new V1ClientError(message, error.status, error.code, error.retryable, error.details, {
      cause: error,
    });
  }
  return new OperationCommandError(message, { cause: error });
}

async function explainOperation(
  client: V1Client,
  type: CancellableOperationType,
  operationId: string,
): Promise<string> {
  const label = `${OPERATION_LABELS[type]} Operation ${operationId}`;
  const inspect = `Inspect it with \`cocod operations show ${type} ${operationId}\`.`;
  try {
    const { state } = await client.getOperation(type, operationId);
    if (state === 'prepared') {
      return `${label} is still prepared. ${inspect} To release it, run \`cocod operations cancel ${type} ${operationId}\`.`;
    }
    const result =
      (type === 'send' && (state === 'pending' || state === 'finalized')) ||
      (type === 'melt' && state === 'finalized');
    const retrieve = result
      ? ` Retrieve the result privately with \`cocod operations result ${type} ${operationId}\`.`
      : '';
    return `${label} is ${state}. ${inspect}${retrieve}`;
  } catch {
    return `Could not read the state of ${label}. ${inspect}`;
  }
}

export interface HistoryWatchOptions {
  /** Size of the first history page refetched on every (re)connection. */
  limit: number;
  /** Suppresses unchanged entries within the recent history window. */
  onEntry(entry: HistoryDocument): void;
  onDisconnect?(): void;
  reconnectDelayMs?: number;
}

/**
 * Reports history changes after `initial` until a non-retryable failure, such as a stopped Coco
 * Session. Events have no replay, so each connection refetches the first page once the stream is
 * open, and each invalidation refetches the entry it names.
 */
export async function watchHistory(
  client: V1Client,
  initial: readonly HistoryDocument[],
  options: HistoryWatchOptions,
): Promise<never> {
  const reported = new Map(
    initial.slice(0, HISTORY_WATCH_LIMIT).map((entry) => [entry.id, JSON.stringify(entry)]),
  );
  const report = (entries: readonly HistoryDocument[]) => {
    for (const entry of entries) {
      const serialized = JSON.stringify(entry);
      if (reported.get(entry.id) === serialized) continue;
      reported.delete(entry.id);
      reported.set(entry.id, serialized);
      if (reported.size > HISTORY_WATCH_LIMIT) reported.delete(reported.keys().next().value!);
      options.onEntry(entry);
    }
  };

  while (true) {
    const stream = new AbortController();
    const waiting = new Set<string>();
    let refetches = Promise.resolve();
    try {
      try {
        await client.watchEvents(
          (event) => {
            if (event.type !== 'history.updated') return;
            const { id } = event.data;
            if (waiting.has(id)) return;
            waiting.add(id);
            refetches = refetches.then(async () => {
              // An update during the read may require one more read of this ID.
              waiting.delete(id);
              report(await readHistoryEntry(client, id));
            });
            void refetches.catch(() => stream.abort());
            // Apply backpressure instead of queuing an unbounded chain on a slow connection.
            if (waiting.size >= HISTORY_WATCH_LIMIT) return refetches;
          },
          {
            signal: stream.signal,
            onOpen: async () => {
              const { items } = await client.listHistory({ offset: 0, limit: options.limit });
              report(items.toReversed());
            },
          },
        );
      } finally {
        // Preserve a refetch failure even if it ended the stream with AbortError.
        await refetches;
      }
    } catch (error) {
      if (error instanceof V1ClientError && !error.retryable) throw error;
    }
    options.onDisconnect?.();
    await Bun.sleep(options.reconnectDelayMs ?? HISTORY_WATCH_RECONNECT_DELAY_MS);
  }
}

/** An invalidated entry that no longer exists has nothing to report. */
async function readHistoryEntry(client: V1Client, id: string): Promise<HistoryDocument[]> {
  try {
    return [await client.getHistoryEntry(id)];
  } catch (error) {
    if (error instanceof V1ClientError && error.status === 404) return [];
    throw error;
  }
}

async function callDaemon(path: string, options: DaemonCallOptions = {}): Promise<CommandResponse> {
  const endpoint = configuredClientEndpoint(options.url);
  const response = await requestDaemon(endpoint, path, options);

  if (!response.ok) {
    const errorData = (await response.json()) as { error?: string };
    throw new Error(errorData.error || `HTTP ${response.status}`);
  }

  return response.json() as Promise<CommandResponse>;
}

function isProtectedPath(path: string): boolean {
  return new URL(path, DEFAULT_CLIENT_URL).pathname !== '/health';
}

async function buildRequestHeaders(
  path: string,
  credentialFile: string | undefined,
  hasJsonBody = false,
): Promise<Headers> {
  const headers = new Headers();
  if (hasJsonBody) {
    headers.set('Content-Type', 'application/json');
  }
  if (isProtectedPath(path)) {
    headers.set('Authorization', `Bearer ${await loadClientCredential(credentialFile)}`);
  }
  return headers;
}

export async function isDaemonRunning(options: ClientCredentialOptions = {}): Promise<boolean> {
  try {
    await createV1Client(options).health();
    return true;
  } catch {
    return false;
  }
}

async function waitForDaemonReachable(options: ClientCredentialOptions = {}): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (await isDaemonRunning(options)) {
      return;
    }
    await Bun.sleep(100);
  }

  throw new Error('Cocod Process failed to become reachable within 5 seconds');
}

export async function startDaemonProcess(options: ClientCredentialOptions = {}): Promise<void> {
  const endpoint = configuredClientEndpoint(options.url);
  if (endpoint.explicit) {
    throw explicitEndpointUnavailable(endpoint.url);
  }
  const proc = Bun.spawn({
    cmd: ['bun', 'run', `${import.meta.dir}/index.ts`, 'daemon'],
    env: {
      ...process.env,
      COCOD_LISTEN_HOST: undefined,
      COCOD_LISTEN_PORT: undefined,
    },
    stdout: 'ignore',
    stderr: 'ignore',
    stdin: 'ignore',
  });
  proc.unref();
  await waitForDaemonReachable(options);
}

export async function ensureDaemonRunning(options: ClientCredentialOptions = {}): Promise<void> {
  const endpoint = configuredClientEndpoint(options.url);
  if (await isDaemonRunning({ ...options, url: endpoint.url })) {
    return;
  }

  if (endpoint.explicit) {
    throw explicitEndpointUnavailable(endpoint.url);
  }

  console.log('Starting Cocod Process...');
  await startDaemonProcess({ ...options, url: undefined });
}

/** Polls only while a Coco Session lifecycle transition is still in progress. */
export async function waitForSessionTransition(
  client: V1Client,
  initialStatus: LifecycleStatusDocument,
  options: SessionTransitionWaitOptions = {},
): Promise<LifecycleStatusDocument> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SESSION_TRANSITION_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? SESSION_TRANSITION_POLL_INTERVAL_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Session transition timeout must be a positive finite number');
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new Error('Session transition poll interval must be a positive finite number');
  }

  const startedAt = performance.now();
  let status = initialStatus;
  while (status.cocoSession.state === 'starting' || status.cocoSession.state === 'stopping') {
    const remainingMs = timeoutMs - (performance.now() - startedAt);
    if (remainingMs <= 0) {
      throw new Error(
        `Coco Session transition did not finish within ${Math.ceil(timeoutMs / 1_000)} seconds`,
      );
    }
    await Bun.sleep(Math.min(pollIntervalMs, remainingMs));
    status = await client.status();
  }

  return status;
}

async function waitForOperationalSession(client: V1Client): Promise<void> {
  await waitForSessionTransition(client, await client.status());
}

export async function handleV1Command<T>(
  action: (client: V1Client) => Promise<T>,
  options: ClientCredentialOptions = {},
): Promise<T> {
  try {
    await ensureDaemonRunning(options);
    return await action(createV1Client(options));
  } catch (error) {
    exitForClientError(error);
  }
}

/** Runs a Wallet command once any in-progress Coco Session transition has finished. */
export async function handleWalletCommand<T>(
  action: (client: V1Client) => Promise<T>,
  options: ClientCredentialOptions = {},
): Promise<T> {
  try {
    await ensureDaemonRunning(options);
    const client = createV1Client(options);
    await waitForOperationalSession(client);
    return await action(client);
  } catch (error) {
    exitForClientError(error);
  }
}

export async function handleDaemonCommand(
  path: string,
  options: DaemonCallOptions = {},
): Promise<CommandResponse> {
  try {
    await ensureDaemonRunning({ credentialFile: options.credentialFile, url: options.url });
    await waitForOperationalSession(createV1Client(options));
    const result = await callDaemon(path, options);

    if (result.error) {
      console.log(result.error);
      process.exit(1);
    }

    if (result.output !== undefined) {
      printValue(result.output);
    }

    return result;
  } catch (error) {
    exitForClientError(error);
  }
}

/** Reads `/v1/events`, delivering each validated event document in order. */
async function watchV1Events(
  endpoint: ClientEndpoint,
  credentialFile: string | undefined,
  onEvent: (event: ResourceEventDocument) => void | Promise<void>,
  options: { signal?: AbortSignal; onOpen?: () => void | Promise<void> } = {},
): Promise<void> {
  const response = await fetch(new URL('/v1/events', `${endpoint.url}/`), {
    headers: await buildRequestHeaders('/v1/events', credentialFile ?? CLIENT_CREDENTIAL_FILE),
    signal: options.signal,
  });
  if (!response.ok) {
    throw await toClientError(response);
  }
  if (!response.body) {
    throw new Error('The event stream has no body');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    await options.onOpen?.();
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice('data:'.length).replace(/^ /, ''))
          .join('\n');
        if (data) {
          const event = parseClientEvent(JSON.parse(data));
          if (event) await onEvent(event);
        }
        boundary = /\r?\n\r?\n/.exec(buffer);
      }
    }
  } finally {
    // Parsing and callbacks can fail while the server still owns live subscriptions.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function configuredClientEndpoint(url?: string): ClientEndpoint {
  const commandUrl = url ?? program.opts<{ url?: string }>().url;
  return resolveClientEndpoint(commandUrl);
}

async function requestDaemon(
  endpoint: ClientEndpoint,
  path: string,
  options: DaemonCallOptions = {},
): Promise<Response> {
  const { method = 'GET', body, credentialFile = CLIENT_CREDENTIAL_FILE } = options;
  return fetch(new URL(path, `${endpoint.url}/`), {
    method,
    headers: await buildRequestHeaders(path, credentialFile, body !== undefined),
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function requestV1<T>(
  endpoint: ClientEndpoint,
  path: string,
  method: 'GET' | 'POST',
  body: object | undefined,
  schema: RuntimeSchema<T>,
  credentialFile = CLIENT_CREDENTIAL_FILE,
): Promise<T> {
  const response = await requestDaemon(endpoint, path, { method, body, credentialFile });
  if (!response.ok) {
    throw await toClientError(response);
  }
  try {
    return schema.parse(await response.json());
  } catch (cause) {
    // Parser diagnostics may contain sensitive response data.
    throw new Error(`Invalid ${schema.name} response`, { cause });
  }
}

async function toClientError(response: Response): Promise<Error> {
  try {
    const error = v1ErrorSchema.parse(await response.json()).error;
    return new V1ClientError(
      error.message,
      response.status,
      error.code,
      error.retryable,
      error.details,
    );
  } catch (cause) {
    return new Error(`HTTP ${response.status} returned an invalid v1 error response`, { cause });
  }
}

function printValue(value: unknown): void {
  if (typeof value === 'string') {
    console.log(value);
    return;
  }
  try {
    console.log(JSON.stringify(value, null, 2) ?? String(value));
  } catch {
    console.log(String(value));
  }
}

function exitForClientError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof OperationCommandError) {
    // Keeps the Operation ID even when the connection failed with a message matched below.
    console.error(message);
  } else if (message.includes('fetch failed') || message.includes('Connection refused')) {
    console.error('Cocod Process is not running and failed to auto-start');
  } else if (error instanceof V1ClientError) {
    console.error(`${error.message} [${error.code}]`);
  } else {
    console.error(message);
  }
  process.exit(1);
}

function explicitEndpointUnavailable(url: string): Error {
  return new Error(
    `Cannot connect to the explicit Cocod endpoint ${url}; no local process was started`,
  );
}

export { program, callDaemon };
