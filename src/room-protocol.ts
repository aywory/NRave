import type { ChatEntry, ChatReactions, ChatSnapshot } from '../shared/chat.js'
import type { PlaybackIssue, PlaybackTimeline, RoomRole } from '../shared/playback.js'
import type { ProfileStyle } from '../shared/room-profile.js'
import type { VideoQueue } from '../shared/video-queue.js'

export type Role = RoomRole
export type Connection = 'connecting' | 'connected' | 'resuming' | 'reconnecting' | 'replaced' | 'closed' | 'removed'

export type Member = { role: Role; videoAccess?: boolean; online: boolean; hidden?: boolean; ready: boolean; nickname?: string; typingFor?: number; issue?: PlaybackIssue | null; issueFor?: number; position?: number | null; rutubePrimed?: boolean }
export type Presence = { type: 'presence'; members: Member[]; canInvite: boolean; inviteActive: boolean; formerNames?: Record<string, string>; guestEpoch: number; mediaVersion?: number }
export type Suggestion = { url: string; title: string }
export type ChatUpdate = { type: 'chat-snapshot'; chat: ChatSnapshot }
  | { type: 'chat-profiles'; styles: Partial<Record<Role, ProfileStyle>> }
  | { type: 'chat-entry'; epoch: number; entry: ChatEntry }
  | { type: 'chat-reaction'; epoch: number; sequence: number; reactions: ChatReactions; reactionRevision: number }
  | { type: 'chat-error'; retryAfterMs?: number; expired?: boolean; id: string; error: string }
export type RoomUpdate = (PlaybackTimeline & { type: 'timeline' }) | Presence | ChatUpdate
  | { type: 'suggestion'; suggestion: Suggestion | null }
  | { type: 'video-queue'; queue: VideoQueue }

export type ResumedMessage = { type: 'resumed'; id: number; connectionId: string; tabId?: string; serverRun?: string; clientTime: number; serverTime: number; timeline: PlaybackTimeline; presence: Presence; suggestion: Suggestion | null; queue?: VideoQueue; pollInterval?: number }

export type ServerMessage = RoomUpdate | ResumedMessage
  | { type: 'replaced' }
  | { type: 'pong'; clientTime: number; serverTime: number }
