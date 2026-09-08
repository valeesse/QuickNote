import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(async () => ({
  plugins: [react()],
  resolve: {
    dedupe: ["yjs", "y-protocols"],
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@ui": path.resolve(__dirname, "../../packages/ui/src"),
      "@contracts": path.resolve(__dirname, "../../packages/contracts/src"),
      "react": path.resolve(__dirname, "node_modules/react"),
      "react-dom": path.resolve(__dirname, "node_modules/react-dom"),
      "lucide-react": path.resolve(__dirname, "node_modules/lucide-react"),
      "yjs": path.resolve(__dirname, "node_modules/yjs"),
      "y-indexeddb": path.resolve(__dirname, "node_modules/y-indexeddb"),
      "y-protocols": path.resolve(__dirname, "node_modules/y-protocols"),
      "@codemirror": path.resolve(__dirname, "node_modules/@codemirror"),
      "@lezer": path.resolve(__dirname, "node_modules/@lezer"),
      "turndown": path.resolve(__dirname, "node_modules/turndown"),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 40,
            },
            {
              name: "vendor-crdt",
              test: /node_modules[\\/](yjs|y-indexeddb|lib0)[\\/]/,
              priority: 10,
            },
            {
              name: "vendor-codemirror-core",
              test: /node_modules[\\/]@codemirror[\\/](state|view)[\\/]/,
              priority: 21,
            },
            {
              name: "vendor-codemirror-language",
              test: /node_modules[\\/](@codemirror|@lezer)[\\/]/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
}));
