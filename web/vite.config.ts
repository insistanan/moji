import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: { alias: { '@shared': fileURLToPath(new URL('../shared', import.meta.url)) } },
  esbuild: { jsx: 'automatic' },
  server: { cors: false },
  build: {
    // 按需加载的 beautiful-mermaid 单块较大，其余依赖拆成独立 chunk 便于缓存。
    chunkSizeWarningLimit: 1700,
    rollupOptions: {
      onwarn(warning, warn) {
        // React 客户端指令和第三方预打包注释对纯浏览器产物无意义。
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE' || warning.code === 'INVALID_ANNOTATION') return;
        warn(warning);
      },
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
          if (/node_modules\/(framer-motion|motion)\//.test(id)) return 'motion';
          if (/node_modules\/katex\//.test(id)) return 'katex';
          if (/node_modules\/zod\//.test(id)) return 'zod';
        },
      },
    },
  },
});
