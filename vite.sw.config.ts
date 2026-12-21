import { defineConfig } from 'vite';

// 第二段构建：把 src/sw.ts 打成自包含的经典脚本 dist/client/sw.js。
// 与主构建分开，Service Worker 不会经过 index.html，也不会被前端的路由/预加载逻辑干扰。
export default defineConfig({
  build: {
    outDir: 'dist/client',
    emptyOutDir: false,
    lib: {
      entry: 'src/sw.ts',
      formats: ['iife'],
      name: 'XianyingServiceWorker',
      fileName: () => 'sw.js',
    },
    rollupOptions: {
      output: { inlineDynamicImports: true },
    },
  },
});
