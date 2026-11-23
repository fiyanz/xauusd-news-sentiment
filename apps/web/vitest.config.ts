/**
 * Konfigurasi vitest apps/web: alias `@/` mengikuti tsconfig Next supaya
 * route handler (yang mengimpor `@/lib/...`) bisa diuji di interface HTTP-nya.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});