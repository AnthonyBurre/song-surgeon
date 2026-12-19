import { defineConfig } from 'vite';

// GitHub Pages serves a project site from /<repo>/, so production builds — and
// `vite preview` of them — use that base path. The dev server stays at root.
export default defineConfig(({ command, isPreview }) => ({
  base: command === 'build' || isPreview ? '/song-surgeon/' : '/',
  worker: { format: 'es' },
}));
