import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e/shots',
  workers: 1,
  timeout: 180_000,
  reporter: 'list',
});
