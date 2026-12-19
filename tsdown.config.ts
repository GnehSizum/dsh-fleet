import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/ops.ts'],
    format: 'esm',
    platform: 'node',
    target: 'node24',
    outDir: 'lib',
    fixedExtension: false,
    dts: false,
    deps: {
      alwaysBundle: ['@deepseek-ai/schemastery', '@deepseek-ai/cosmokit'],
      onlyBundle: ['@deepseek-ai/schemastery', '@deepseek-ai/cosmokit'],
    },
  },
  {
    entry: { client: 'src/client/index.tsx' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    dts: false,
    clean: false,
    deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom', /^@deepseek-ai\//] },
    outputOptions: {
      entryFileNames: 'client.js',
      banner: 'window.__ModuleLoader__.load({ id: "dsh-fleet", factory: (require) => {',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      footer: 'return module.exports; } });',
    },
  },
])
