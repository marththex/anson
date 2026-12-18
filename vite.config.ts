import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `npm run dev` (scripts/dev.ts) sets these. Vite binds loopback only and proxies /api to the
// server without rewriting Host, so the server's Host and Origin rules see the Vite origin.
const webPort = Number(process.env.ANSON_DEV_WEB_PORT || 5173) || 5173;
const apiPort = Number(process.env.ANSON_DEV_API_PORT || 3000) || 3000;

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist/web', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: webPort,
    strictPort: true,
    proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false } },
  },
});
