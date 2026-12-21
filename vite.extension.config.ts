import { defineConfig } from 'vite'

// The FeatherTune Rooms browser extension (Chrome, Edge and other Chromium
// browsers). Load dist-extension with "Load unpacked", or zip it.
export default defineConfig({
  root: 'extension',
  // Its own cache, so it can run beside the app's dev server.
  cacheDir: '../node_modules/.vite-extension',
  base: './',
  build: {
    outDir: '../dist-extension',
    emptyOutDir: true,
    // Extensions may not run code from strings, and don't need source maps.
    modulePreload: false,
    rollupOptions: {
      input: {
        popup: 'extension/popup.html',
        offscreen: 'extension/offscreen.html',
        background: 'extension/background.ts',
      },
      output: {
        // The manifest names the service worker's file.
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
      },
    },
  },
})
