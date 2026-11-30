export const UPLOAD_LIMIT_MIB = 512
export const MAX_UPLOAD_BYTES = UPLOAD_LIMIT_MIB * 1024 * 1024
export const UPLOAD_PART_BYTES = 8 * 1024 * 1024
export const ROOM_FILES_LIMIT = 4 * 1024 * 1024 * 1024

export function videoFileType(name) {
  const extension = name.trim().match(/\.(mp4|webm)$/i)?.[1]?.toLowerCase()
  return extension ? 'video/' + extension : null
}

/** @param {string} name */
export function uploadedVideoTitle(name) {
  return name.replace(/[\\/\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 150) || 'Видео из файла'
}
