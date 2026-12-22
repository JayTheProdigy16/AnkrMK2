// Bundles the node daemon (server/) into a single dependency-free file: dist-node/ankrd.mjs.
// Copy that one file to any machine with Node 20+ to make it an Ankr node.
import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    ssr: 'server/index.ts',
    outDir: 'dist-node',
    emptyOutDir: true,
    target: 'node20',
    minify: false,
    rollupOptions: { output: { entryFileNames: 'ankrd.mjs', format: 'es' } },
  },
  ssr: { noExternal: true },
});
