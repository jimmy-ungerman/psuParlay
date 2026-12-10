import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3001', changeOrigin: true },
    },
  },
  // Component tests (server tests under test/ run on node:test)
  test: {
    environment: 'jsdom',
    include: ['client/**/*.test.{js,jsx}'],
  },
  build: {
    outDir: 'dist',
  },
});
