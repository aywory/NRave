import {
  BufferTarget, Conversion, Input, MP4, Mp4OutputFormat, NullTarget, Output, QUALITY_HIGH,
  UnsupportedInputFormatError, UrlSource, WEBM, WebMOutputFormat, type Target,
} from 'mediabunny'

type Container = 'mp4' | 'webm'
export type DownloadVariant = { height: number; container: Container }
export type DownloadInfo = {
  width: number
  height: number
  container: Container
  variants: DownloadVariant[]
}

const heights = [2160, 1440, 1080, 720, 480, 360, 240]
const outputLimit = 256 * 1024 * 1024
const sourceRequest: RequestInit = { credentials: 'omit', referrerPolicy: 'no-referrer' }

export class VideoDownloadError extends Error {}

async function readVideo<T>(url: URL, signal: AbortSignal, read: (input: Input) => Promise<T>) {
  signal.throwIfAborted()
  const input = new Input({
    formats: [MP4, WEBM],
    source: new UrlSource(url, { requestInit: sourceRequest, getRetryDelay: () => null, maxCacheSize: 16 * 1024 * 1024 }),
  })
  const dispose = () => input.dispose()
  signal.addEventListener('abort', dispose, { once: true })
  try {
    return await read(input)
  } finally {
    signal.removeEventListener('abort', dispose)
    input.dispose()
  }
}

async function resizedConversion(input: Input, { container, height }: DownloadVariant, target: Target) {
  const video = await input.getPrimaryVideoTrack()
  const audio = await input.getPrimaryAudioTrack()
  const format = container === 'mp4' ? new Mp4OutputFormat({ fastStart: false }) : new WebMOutputFormat()
  const output = new Output({ format, target })
  const conversion = await Conversion.init({ input, output, tracks: 'primary', video: { height, quality: QUALITY_HIGH } })
  return conversion.isValid && video && conversion.utilizedTracks.includes(video)
    && (!audio || conversion.utilizedTracks.includes(audio)) ? conversion : null
}

export async function inspectDownload(url: URL, signal: AbortSignal): Promise<DownloadInfo> {
  try {
    return await readVideo(url, signal, async (input) => {
      const container = await input.getFormat() === MP4 ? 'mp4' : 'webm'
      const track = await input.getPrimaryVideoTrack()
      if (!track) throw new VideoDownloadError('В этом файле нет видеодорожки.')
      const [width, height] = await Promise.all([track.getDisplayWidth(), track.getDisplayHeight()])
      const variants: DownloadVariant[] = []
      if (typeof VideoEncoder !== 'undefined' && await track.canDecode()) {
        for (const size of heights.filter((size) => size < height)) {
          signal.throwIfAborted()
          for (const format of [container, container === 'mp4' ? 'webm' : 'mp4'] as const) {
            const variant = { height: size, container: format }
            if (await resizedConversion(input, variant, new NullTarget())) {
              variants.push(variant)
              break
            }
          }
        }
      }
      return { width, height, container, variants }
    })
  } catch (error) {
    if (error instanceof UnsupportedInputFormatError) throw new VideoDownloadError('Нужна прямая ссылка на файл MP4 или WebM.')
    throw error
  }
}

export async function downloadOriginal(url: URL, container: Container, signal: AbortSignal) {
  const response = await fetch(url, { ...sourceRequest, signal })
  if (!response.ok || response.headers.get('Content-Type')?.startsWith('text/')) {
    void response.body?.cancel().catch(() => {})
    throw new VideoDownloadError('Не удалось получить исходный видеофайл.')
  }
  return (await response.blob()).slice(0, undefined, `video/${container}`)
}

export async function downloadResized(url: URL, variant: DownloadVariant, signal: AbortSignal, progress: (fraction: number) => void) {
  return readVideo(url, signal, async (input) => {
    const target = new BufferTarget()
    target.on('write', ({ end }) => {
      if (end > outputLimit) throw new VideoDownloadError('Для этого качества файл слишком большой. Выберите меньшее разрешение или оригинал.')
    })
    const conversion = await resizedConversion(input, variant, target)
    if (!conversion) throw new VideoDownloadError('Это качество недоступно в браузере. Попробуйте выбрать оригинал.')
    conversion.onProgress = progress
    const cancel = () => void conversion.cancel().catch(() => {})
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      await conversion.execute()
      if (!target.buffer) throw new VideoDownloadError('Не удалось подготовить видео.')
      return new Blob([target.buffer], { type: `video/${variant.container}` })
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  })
}
