import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@shared': fileURLToPath(new URL('./shared', import.meta.url)) } },
  test: {
    environment: 'node',
    exclude: ['**/node_modules/**', 'out/**', 'e2e/**'],
    environmentMatchGlobs: [['ui/**/*.test.tsx', 'jsdom']],
  },
});
