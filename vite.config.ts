import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 前端构建到 dist/client；Service Worker 由 vite.sw.config.ts 追加构建为 sw.js。
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: true,
    assetsDir: 'assets',
  },
});
