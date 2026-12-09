import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the page talks to the API server (pnpm --filter @flexy/desk-app api).
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { "/api": "http://localhost:8787" } },
});
