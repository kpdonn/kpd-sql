import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // PGlite boots a whole Postgres in WASM; give the first query some room.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
})
