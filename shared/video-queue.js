export const VIDEO_QUEUE_LIMIT = 20

/** @typedef {{id: string, media: import('./playback.js').MediaSource, position: number}} QueuedVideo */
/** @typedef {{revision: number, items: QueuedVideo[]}} VideoQueue */
