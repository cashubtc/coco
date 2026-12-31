import react from '@vitejs/plugin-react';
import { configDefaults, defineConfig } from 'vitest/config';

const integration = 'src/test/integration.test.ts';

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  test:
    mode === 'browser'
      ? {
          include: [integration],
          browser: {
            enabled: true,
            provider: 'playwright',
            headless: true,
            instances: [{ browser: 'chromium' }],
            screenshotFailures: false,
          },
          testTimeout: 30000,
        }
      : { environment: 'jsdom', exclude: [...configDefaults.exclude, integration] },
}));
