import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string;
};

function resolveManualChunk(id: string): string | undefined {
  const norm = id.replace(/\\/g, '/');
  if (norm.includes('/node_modules/')) {
    if (norm.includes('/node_modules/three/')) return 'vendor-three';
    if (
      /\/node_modules\/(mqtt|mqtt-packet|readable-stream|buffer|events|process|string_decoder|safe-buffer|inherits|util-deprecate|ws|commist|concat-stream|duplexify|end-of-stream|help-me|lru-cache|number-allocator|reinterval|rfdc|split2|through2|typedarray|xtend|worker-timers|fast-deep-equal)\//.test(
        norm
      )
    ) {
      return 'vendor-mqtt';
    }
    return undefined;
  }
  if (norm.includes('/src/scene/')) return 'feature-scene';
  if (norm.includes('/src/ui/')) return 'feature-ui';
  return undefined;
}

export default defineConfig({
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
  worker: {
    format: 'es',
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
