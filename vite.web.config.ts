import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The listen-together web app, published to GitHub Pages at
// https://fancyducky.github.io/FeatherTune/
export default defineConfig({
  root: 'web',
  // Its own cache, so it can run beside the app's dev server.
  cacheDir: '../node_modules/.vite-web',
  base: '/FeatherTune/',
  plugins: [react()],
  build: {
    outDir: '../dist-web',
    emptyOutDir: true,
  },
  server: {
    port: 5180,
    fs: { allow: ['..'] },
  },
})
