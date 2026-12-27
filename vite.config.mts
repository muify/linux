import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(rootDir, 'src/renderer'),
  base: './',
  publicDir: path.join(rootDir, 'build'),
  plugins: [react()],
  build: {
    outDir: path.join(rootDir, 'dist/renderer'),
    emptyOutDir: true,
    target: 'chrome140',
    sourcemap: false,
    reportCompressedSize: false
  },
  server: {
    port: 5173,
    strictPort: true
  }
});
