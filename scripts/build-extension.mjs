import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { zipSync } from 'fflate'

const output = process.argv[2] ?? 'dist'
const files = await Promise.all([
  'browser-extension/manifest.json', 'browser-extension/worker.js', 'browser-extension/room.js',
  'shared/media-links.js', 'shared/playback.js', 'shared/video-platforms.js',
].map(async (file) => [file.replace(/^browser-extension\//, ''), await readFile(file)]))

await mkdir(output, { recursive: true })
await writeFile(join(output, 'nrave-extension.zip'), zipSync(Object.fromEntries(files)))
