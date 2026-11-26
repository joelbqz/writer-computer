import { defineConfig } from "vite-plus";

// Like the playground, the reader mounts the desktop app's editor straight
// from its source tree, so `@` points at the desktop `src` directory as it
// does in `apps/desktop/vite.config.ts`. `base: "./"` keeps the built page
// servable from any path by the CLI's static server.
export default defineConfig({
  base: "./",
  resolve: {
    alias: {
      "@": new URL("../desktop/src", import.meta.url).pathname,
      "@shared": new URL("../desktop/shared", import.meta.url).pathname,
    },
  },
  server: { port: 1431, strictPort: true },
  build: {
    // One page loading the whole editor (Mermaid, KaTeX, languages) from a
    // local server; chunk size doesn't matter here.
    chunkSizeWarningLimit: 4096,
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
