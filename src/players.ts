import type { MediaSource } from '../shared/playback.js'
import { nativePlayer } from './players/native.js'
import type { Player, Report } from './players/player.js'
import { rutubePlayer } from './players/rutube.js'
import { vkPlayer } from './players/vk.js'
import { youtubePlayer } from './players/youtube.js'

export type { Player, PlayerEvent, Reading } from './players/player.js'

export function mountPlayer(stage: HTMLElement, media: MediaSource, muted: boolean, report: Report, startPosition?: number, autoplay = false): Player {
  if (media.provider === 'youtube') return youtubePlayer(stage, media, muted, report)
  if (media.provider === 'vk') return vkPlayer(stage, media, muted, report)
  if (media.provider === 'rutube') return rutubePlayer(stage, media, muted, report, startPosition, autoplay)
  return nativePlayer(stage, media, muted, report)
}
