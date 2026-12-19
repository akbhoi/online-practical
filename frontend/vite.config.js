import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        console: resolve(import.meta.dirname, 'index.html'),
        java: resolve(import.meta.dirname, 'java.html'),
        python: resolve(import.meta.dirname, 'python.html'),
        teacher: resolve(import.meta.dirname, 'teacher.html'),
      },
    },
  },
});
