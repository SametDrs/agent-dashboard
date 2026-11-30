import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { fileURLToPath } from 'node:url';

const root = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const alias = { '@shared': root('./shared') };

/**
 * Dev server only: @vitejs/plugin-react injects an inline React Refresh preamble, which the
 * strict production CSP (script-src 'self') blocks. Builds keep the strict policy.
 */
function devCsp(): Plugin {
  return {
    name: 'dev-csp',
    apply: 'serve',
    transformIndexHtml: html => html.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"),
  };
}

export default defineConfig({
  main: {
    resolve: { alias },
    build: {
      rollupOptions: {
        input: { index: root('./app/main/index.ts'), core: root('./core/src/main.ts') },
      },
    },
  },
  preload: {
    resolve: { alias },
    build: {
      rollupOptions: {
        input: { index: root('./app/preload/index.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: root('./ui'),
    plugins: [react(), devCsp()],
    resolve: { alias },
    build: { rollupOptions: { input: root('./ui/index.html') } },
  },
});
