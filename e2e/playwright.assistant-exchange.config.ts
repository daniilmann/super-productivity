import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './electron',
  testMatch: [
    'assistant-exchange.fork.spec.ts',
    'assistant-dialogue.fork.spec.ts',
    'assistant-measurement.fork.spec.ts',
    ...(process.env.SP_ASSISTANT_DRAFT_E2E_ZIP ? ['assistant-draft.fork.spec.ts'] : []),
  ],
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 60_000,
  outputDir: '../.tmp/assistant-exchange/test-results',
  reporter: 'line',
});
