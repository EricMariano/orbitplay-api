import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// Unit tests. SWC transforms TS with decorator metadata so Nest DI works.
export default defineConfig({
  test: {
    globals: true,
    root: './',
    include: ['src/**/*.spec.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.spec.ts', 'src/**/*.module.ts', 'src/main.ts', 'src/openapi.ts'],
      // Floor just under today's unit coverage (45/41/32/47%): blocks drops, not merges.
      // Raise it as specs land; the e2e suite covers most of the rest.
      thresholds: { statements: 44, branches: 40, functions: 31, lines: 45 },
    },
  },
  plugins: [swc.vite()],
});
