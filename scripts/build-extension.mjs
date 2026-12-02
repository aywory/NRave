import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zipSync } from 'fflate'

export async function extensionArchive() {
  const files = await Promise.all([
    'browser-extension/manifest.json', 'browser-extension/worker.js', 'browser-extension/room.js',
    'shared/media-links.js', 'shared/playback.js', 'shared/video-platforms.js',
  ].map(async (file) => [file.replace(/^browser-extension\//, ''), await readFile(new URL(`../${file}`, import.meta.url))]))
  return zipSync(Object.fromEntries(files))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const output = process.argv[2] ?? 'dist'
  await mkdir(output, { recursive: true })
  await writeFile(join(output, 'nrave-extension.zip'), await extensionArchive())
}
