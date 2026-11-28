import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runServer } from './server/index.js'

const root = fileURLToPath(new URL('.', import.meta.url))
if (!existsSync(new URL('./dist/index.html', import.meta.url))) {
  const { build } = await import('vite')
  await build({ root })
}
await runServer()
