import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// In-process Hub test rigs import `../backend/**`, whose dependencies (such as
// zod v4) live in `../backend/node_modules` rather than `mobile/node_modules`.
// Pin `zod` to backend's copy when present so Vitest never picks up an unrelated
// older `zod` from an ancestor directory outside the repository.
const backendZod = resolve(import.meta.dirname, '../backend/node_modules/zod');

export default defineConfig({
  plugins: [
    react(),
    // Node 22 has `node:sqlite` (`isBuiltin('node:sqlite') === true`) but omits
    // it from `module.builtinModules`, which Vitest uses to build
    // `resolve.external`. Externalize it explicitly so Vite 8 does not reject
    // backend store imports in the in-process Hub test rig on Node 22.
    {
      name: 'externalize-node-sqlite',
      enforce: 'pre',
      resolveId(id) {
        if (id === 'node:sqlite') return { id, external: true };
      },
    },
  ],
  // One React and one copy of each store for the app and the web UI's modules it draws with.
  resolve: {
    dedupe: ['react', 'react-dom', 'zustand', 'lucide-react'],
    ...(existsSync(backendZod) ? { alias: { zod: backendZod } } : {}),
  },
  test: {
    environment: 'jsdom',
    globals: false,
    include: ['src/__tests__/**/*.test.{ts,tsx}'],
    setupFiles: ['src/__tests__/setup.ts'],
  },
});
