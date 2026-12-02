import { defineConfig } from 'vite'
import { extensionArchive } from './scripts/build-extension.mjs'

export default defineConfig({
  plugins: [{
    name: 'nrave-extension',
    apply: (config, { command }) => command === 'build' && !config.build?.ssr,
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'nrave-extension.zip', source: await extensionArchive() })
    },
  }],
})
