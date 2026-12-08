import type { PaymentRequestReceiveTransportHandler } from '../infra/handlers/paymentRequestReceive/PaymentRequestReceiveTransportHandlerProvider.ts';
import type { Manager } from '../Manager.ts';
import type { Plugin, PluginContext } from './types.ts';

/** Explicit method selections keep new consumer methods out of the plugin contract by default. */
export function createPluginGroups(
  manager: Manager,
  register: (handler: PaymentRequestReceiveTransportHandler) => () => void,
) {
  const { balances } = manager.wallet;
  const { send, mint: issuance } = manager.ops;
  const { mint, quotes, paymentRequests } = manager;
  return {
    paymentRequests: {
      parse: paymentRequests.parse.bind(paymentRequests),
      prepare: paymentRequests.prepare.bind(paymentRequests),
      execute: paymentRequests.execute.bind(paymentRequests),
    },
    'paymentRequests.incoming': { ingestPayload: paymentRequests.incoming.ingestPayload },
    incomingPaymentTransports: { register },
    events: { on: manager.on.bind(manager), once: manager.once.bind(manager) },
    'wallet.balances': {
      byMint: balances.byMint.bind(balances),
      byMintAndUnit: balances.byMintAndUnit.bind(balances),
      byUnit: balances.byUnit.bind(balances),
      total: balances.total.bind(balances),
      totalByUnit: balances.totalByUnit.bind(balances),
    },
    mint: { addMint: mint.addMint.bind(mint), isTrustedMint: mint.isTrustedMint.bind(mint) },
    'quotes.mint': { import: quotes.mint.import.bind(quotes.mint) },
    'ops.mint': {
      listByQuote: issuance.listByQuote.bind(issuance),
      prepare: issuance.prepare.bind(issuance),
      execute: issuance.execute.bind(issuance),
    },
    'ops.send': { prepare: send.prepare.bind(send), execute: send.execute.bind(send) },
  };
}

export type PluginGroups = ReturnType<typeof createPluginGroups>;

export class PluginDeclarationError extends Error {}

export function selectPluginApi<Req extends readonly (keyof PluginGroups)[]>(
  plugin: Plugin<Req>,
  groups: Partial<PluginGroups>,
): PluginContext<Req>['api'] {
  const api: Record<string, Record<string, unknown>> = {};
  if (!Array.isArray(plugin.required)) {
    throw new PluginDeclarationError(
      `Plugin "${plugin.name}" must declare a required capability array`,
    );
  }
  const required: readonly (keyof PluginGroups)[] = plugin.required;
  for (const path of required) {
    const group =
      typeof path === 'string' && Object.hasOwn(groups, path) ? groups[path] : undefined;
    if (!group) {
      throw new PluginDeclarationError(
        `Plugin "${plugin.name}" requires unavailable capability "${String(path)}"`,
      );
    }
    const [parent, child] = path.split('.') as [string, string?];
    const node = (api[parent] ??= {});
    if (child) node[child] = { ...group };
    else Object.assign(node, group);
  }
  // Each validated path contributes exactly its own methods, including shared parents.
  return api as PluginContext<Req>['api'];
}
