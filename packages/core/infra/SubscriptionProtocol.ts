import type { DefaultSupportedMintQuoteMethod } from '../api/QuoteApi.ts';

export type JsonRpcId = number;

export type WsRequestMethod = 'subscribe' | 'unsubscribe';

export type SubscriptionKind =
  | 'bolt11_mint_quote'
  | 'onchain_mint_quote'
  | 'bolt12_mint_quote'
  | 'bolt11_melt_quote'
  | 'bolt12_melt_quote'
  | 'onchain_melt_quote'
  | 'proof_state';

const SUPPORTED_SUBSCRIPTION_KINDS = new Set<SubscriptionKind>([
  'bolt11_mint_quote',
  'onchain_mint_quote',
  'bolt12_mint_quote',
  'bolt11_melt_quote',
  'bolt12_melt_quote',
  'onchain_melt_quote',
  'proof_state',
]);

export function isSupportedSubscriptionKind(kind: unknown): kind is SubscriptionKind {
  return typeof kind === 'string' && SUPPORTED_SUBSCRIPTION_KINDS.has(kind as SubscriptionKind);
}

const mintQuoteMethods: Partial<Record<SubscriptionKind, DefaultSupportedMintQuoteMethod>> = {
  bolt11_mint_quote: 'bolt11',
  bolt12_mint_quote: 'bolt12',
  onchain_mint_quote: 'onchain',
};

export function mintQuoteMethodForKind(kind: SubscriptionKind) {
  return mintQuoteMethods[kind];
}

export type UnsubscribeHandler = () => Promise<void>;

export interface SubscribeParams {
  kind: SubscriptionKind;
  subId: string;
  filters: string[];
}

export interface UnsubscribeParams {
  subId: string;
}

export type WsRequest = {
  jsonrpc: '2.0';
  method: WsRequestMethod;
  params: SubscribeParams | UnsubscribeParams;
  id: JsonRpcId;
};

export type WsResponse = {
  jsonrpc: '2.0';
  result?: { status: 'OK'; subId: string };
  error?: { code: number; message: string };
  id: JsonRpcId;
};

export type WsNotification<TPayload> = {
  jsonrpc: '2.0';
  method: 'subscribe';
  params: { subId: string; payload: TPayload };
};
