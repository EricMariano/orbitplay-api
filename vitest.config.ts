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
      // Floor just under today's unit coverage (51/47/40/53%): blocks drops, not merges.
      // Raise it as specs land; the e2e suite covers most of the rest.
      thresholds: { statements: 50, branches: 46, functions: 39, lines: 52 },
    },
  },
  plugins: [swc.vite()],
});
