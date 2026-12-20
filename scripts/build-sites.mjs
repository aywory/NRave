import { copyFile, mkdir, rename, writeFile } from 'node:fs/promises'
import { build } from 'vite'

// Sites serves matching static paths before the Worker. Keep the public video paths on the Worker.
await mkdir('dist/client/media', { recursive: true })
for (const name of ['demo.mp4', 'demo.webm']) {
  await rename(`dist/client/${name}`, `dist/client/media/${name}`)
}

await build({
  build: {
    ssr: 'server/worker.js',
    outDir: 'dist/server',
    copyPublicDir: false,
    emptyOutDir: true,
    rollupOptions: { output: { entryFileNames: 'index.js' } },
  },
})

const config = {
  name: 'nrave',
  main: 'index.js',
  compatibility_date: '2026-09-01',
  triggers: { crons: ['17 * * * *'] },
  assets: { directory: '../client', binding: 'ASSETS', run_worker_first: true },
  d1_databases: [{ binding: 'DB', database_name: 'nrave-rooms', database_id: '00000000-0000-4000-8000-000000000000' }],
  r2_buckets: [{ binding: 'BUCKET', bucket_name: 'nrave-room-videos' }],
}
await writeFile('dist/server/wrangler.json', JSON.stringify(config, null, 2) + '\n')

try {
  await mkdir('dist/.openai', { recursive: true })
  await copyFile('.openai/hosting.json', 'dist/.openai/hosting.json')
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}
