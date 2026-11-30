import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Resolves the path aliases declared in tsconfig.json, including the ones
  // added by `nest g library`. Requires Vite 8, which ships this option.
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.spec.ts'],
    // The `jobs` table is a global queue: `claim()` takes *any* due row, so two spec files that
    // drain it in parallel steal each other's work (`src/jobs/jobs.spec.ts` owns the queue rules,
    // `src/articles/article-generation.spec.ts` owns the pipeline that drains it). Running spec
    // files one at a time is what makes that ownership real. Files are fast; a flake is not.
    fileParallelism: false,
  },
});
