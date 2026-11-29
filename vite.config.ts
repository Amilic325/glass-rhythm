import { defineConfig } from 'vite';

// base 需与 GitHub 仓库名完全一致（大小写敏感）：https://<user>.github.io/<repo>/
export default defineConfig({
  base: '/glass-rhythm/',
  server: {
    port: 5173,
    open: true,
  },
});
