import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/compaction.ts',
    'src/presets.ts',
    'src/cli.ts',
  ],
  format: ['esm'],
  fixedExtension: false,
  outDir: 'dist',
  dts: true,
  clean: true,
  sourcemap: true,
  platform: 'node',
  target: 'node22',
  deps: {
    neverBundle: [
      /^@deepseek-ai\//,
      /^node:/,
    ],
  },
})
