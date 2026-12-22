import { describePostgres } from './harness.ts';
import { runWalletIsolation } from './walletIsolation.ts';

describePostgres('Bun.SQL wallet RLS', () => runWalletIsolation('Bun.SQL'));
