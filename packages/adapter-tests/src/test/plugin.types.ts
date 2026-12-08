import { initializeCoco, type CocoConfig, Manager } from '@cashu/coco-core';
import type {
  Plugin,
  PluginContext,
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
  const plugin: Plugin = {
    name: 'transport',
    onInit(ctx: PluginContext) {
      void ctx.mint.addMint;
      void ctx.wallet.balances.total;
      void ctx.history.getPaginatedHistory;
      void ctx.ops.send.prepare;
      void ctx.quotes.mint.import;
      void ctx.paymentRequests.parse;
      void ctx.paymentRequests.incoming.ingestPayload;
      void ctx.on;
      void ctx.once;
      void ctx.off;
      // @ts-expect-error The legacy service context was removed.
      void ctx.services;
      // @ts-expect-error Secret-bearing keyring stays outside PluginContext.
      void ctx.keyring;
      // @ts-expect-error Mint auth sessions stay application-owned.
      void ctx.auth;
      // @ts-expect-error Session disposal stays application-owned.
      void ctx.dispose;
      // @ts-expect-error Subscription internals stay outside PluginContext.
      void ctx.subscriptions;
      // @ts-expect-error Coco owns event publication.
      void ctx.emit;
      ctx.registerExtension('exampleTransport', { connected: () => true });
      return ctx.registerIncomingPaymentTransport(handler);
    },
  };

  manager.use(plugin);
  manager.use({
    name: 'late-balances',
    onInit(ctx) {
      void ctx.wallet.balances.total;
    },
  });

  await initializeCoco({
    ...config,
    plugins: [
      plugin,
      {
        name: 'configured-events',
        onReady(ctx) {
          return ctx.once('send:pending', ({ token }) => {
            void token;
          });
        },
      },
    ],
  });

  const connected: boolean = manager.ext.exampleTransport.connected();
  await initializeCoco({ ...config, plugins: connected ? [plugin] : [] });
  await Manager.create({ ...config, plugins: [plugin] });

  // @ts-expect-error Capability declarations were removed from Plugin.
  const legacyRequired: Plugin = { name: 'old', required: [] };
  // @ts-expect-error Optional declarations were removed from Plugin.
  const legacyOptional: Plugin = { name: 'old', optional: [] };
  void legacyRequired;
  void legacyOptional;

  return connected;
}
