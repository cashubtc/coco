import { initializeCoco, type CocoConfig, Manager } from '@cashu/coco-core';
import type {
  Plugin,
  PluginCapability,
  PaymentRequestReceiveTransportHandler,
} from '@cashu/coco-core/plugin';

declare module '@cashu/coco-core/plugin' {
  interface PluginExtensions {
    exampleTransport: { connected(): boolean };
  }
}

// Compile as a package consumer so the generated declarations and augmentation are exercised.
export async function installExamples(
  manager: Manager,
  config: CocoConfig,
  handler: PaymentRequestReceiveTransportHandler,
) {
  const plugin: Plugin<
    ['paymentRequests.incoming', 'paymentRequests', 'incomingPaymentTransports']
  > = {
    name: 'transport',
    required: ['paymentRequests.incoming', 'paymentRequests', 'incomingPaymentTransports'],
    onInit(ctx) {
      void ctx.api.paymentRequests.parse;
      void ctx.api.paymentRequests.incoming.ingestPayload;
      // @ts-expect-error Incoming transports only receive the ingestion method.
      void ctx.api.paymentRequests.incoming.create;
      // @ts-expect-error A plugin must declare events.
      void ctx.api.events;
      // @ts-expect-error The former service context was removed.
      void ctx.services;
      ctx.registerExtension('exampleTransport', { connected: () => true });
      return ctx.api.incomingPaymentTransports.register(handler);
    },
  };
  manager.use(plugin);
  manager.use({
    name: 'late balances',
    required: ['wallet.balances'],
    onInit({ api }) {
      void api.wallet.balances.total;
      // @ts-expect-error Inline declarations also restrict the context.
      void api.events;
    },
  });
  await initializeCoco({
    ...config,
    plugins: [
      plugin,
      {
        name: 'configured events',
        required: ['events'],
        onReady({ api }) {
          void api.events.once;
          // @ts-expect-error Each configured plugin gets its own declaration.
          void api.paymentRequests;
        },
      },
    ],
  });
  const connected: boolean = manager.ext.exampleTransport.connected();

  await initializeCoco({ ...config, plugins: connected ? [plugin] : [] });

  const eventsPlugin: Plugin<['events']> = { name: 'events', required: ['events'] };
  const mintPlugin: Plugin<['mint']> = { name: 'mint', required: ['mint'] };
  await initializeCoco({ ...config, plugins: connected ? [eventsPlugin] : [mintPlugin] });
  await Manager.create({ ...config, plugins: connected ? [eventsPlugin] : [mintPlugin] });
  const heterogeneous: CocoConfig<[typeof eventsPlugin, typeof mintPlugin]> = {
    ...config,
    plugins: [
      eventsPlugin,
      {
        name: 'mint',
        required: ['mint'],
        onReady({ api }) {
          void api.mint.isTrustedMint;
          // @ts-expect-error Only the first plugin declares events.
          void api.events;
        },
      },
    ],
  };
  await initializeCoco(heterogeneous);

  const untypedDeclaration: Plugin = {
    name: 'unspecified',
    required: [],
    onInit({ api }) {
      // @ts-expect-error A declaration widened to Plugin cannot guarantee a capability.
      void api.mint;
    },
  };
  manager.use(untypedDeclaration);
  const empty: Plugin<[]> = {
    name: 'empty',
    required: [],
    onReady({ api }) {
      // @ts-expect-error Empty declarations grant no wallet access.
      void api.wallet;
    },
  };
  await initializeCoco({ ...config, plugins: [empty, plugin] });
  // @ts-expect-error Raw services are unavailable.
  const key: PluginCapability = 'seedService';
  // @ts-expect-error The optional declaration was removed.
  const optional: Plugin<[]> = { name: 'old', required: [], optional: [] };
  return connected;
}
