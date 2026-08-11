import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Electron dev server runs on a fixed port; the main process waits on it.
export default defineConfig({
  plugins: [react()],
  base: "./",
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    hmr: {
      protocol: "ws",
      host: "127.0.0.1",
      port: 1421,
    },
  },
  build: {
    target: "es2021",
    sourcemap: false,
  },
});
