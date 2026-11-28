export const CHAT_LIMIT = 600
export const CHAT_HISTORY = 80

/** @typedef {{id: string, sequence: number, role: 'host' | 'guest', text: string}} ChatEntry */
/** @typedef {{epoch: number, messages: ChatEntry[]}} ChatSnapshot */
/** @typedef {{epoch: number, sequence: number}} ChatCursor */
