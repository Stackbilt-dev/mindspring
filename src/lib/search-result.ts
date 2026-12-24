import type { ConversationHit, ConversationResult } from './types'

/** Lowest vector similarity that counts as a match. Keyword matches have no score. */
export const DEFAULT_THRESHOLD = 0.3

/** A hit as the API returns it, with a link that opens the conversation at the message. */
export function toResult({ key: _, ...hit }: ConversationHit, requestUrl: string): ConversationResult {
  const { origin } = new URL(requestUrl)
  return { ...hit, url: `${origin}/#/conversation/${encodeURIComponent(hit.id)}/${hit.position}` }
}
