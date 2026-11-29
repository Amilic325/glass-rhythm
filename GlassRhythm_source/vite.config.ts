import { defineConfig } from 'vite';

// base: './' 让构建产物 dist/index.html 可以直接被静态服务器托管在任意子路径。
export default defineConfig({
  base: './',
  server: {
    port: 5173,
    open: true,
  },
});
