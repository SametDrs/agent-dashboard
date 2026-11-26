import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  resolve: { alias: { '@shared': fileURLToPath(new URL('./shared', import.meta.url)) } },
  server: { proxy: { '/ws': { target: 'ws://127.0.0.1:4317', ws: true } } },
  build: { outDir: 'dist', emptyOutDir: true },
});
