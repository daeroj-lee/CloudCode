import { defineConfig } from 'vite';
import path from 'node:path';
export default defineConfig({
  base: './',
  esbuild: { jsx: 'automatic' },
  server: { host: 'localhost', port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**', '**/.runtime/**', '**/dist-rust/**'] } },
  build: { outDir: 'dist-rust', rollupOptions: { input: path.resolve('index.rust.html') } }
});
