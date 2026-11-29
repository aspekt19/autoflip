import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: {
    jsx: "automatic",
  },
  test: {
    // Preserve the existing mock-history semantics during the Vitest 5 upgrade.
    clearMocks: false,
    environment: "node",
    // Unit tests never read seller pages over the network.
    env: { CAR_DOSSIER_SELLER_TEXT: "off" },
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "eval/**/*.test.ts",
      "scripts/**/*.test.ts",
      "test/golden/**/*.test.ts",
    ],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
