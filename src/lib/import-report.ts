import type { ExtractedConversation } from './extract'
import type { ConversationSkipReason, ImportSkipped } from './types'

const MAX_EXAMPLES = 50

/** The file will never import, so trying again is pointless. The message is shown to the user. */
export class UnusableFileError extends Error {}

/**
 * Counts what an import indexed and what it left out, and why.
 *
 * `state` is saved with each checkpoint and passed back in when a retry
 * resumes. Unreadable items are counted apart from it, because a retry reads
 * the file from the start and meets them all again.
 */
export class ImportReport {
  private unreadable = 0

  constructor(
    private readonly state: { indexed: number; skipped: ImportSkipped } = {
      indexed: 0,
      skipped: { conversations: {}, messages: {}, examples: [] },
    }
  ) {}

  indexed(): void {
    this.state.indexed++
  }

  unreadableItem(): void {
    this.unreadable++
  }

  skipConversation(id: string | null, reason: ConversationSkipReason): void {
    const { conversations, examples } = this.state.skipped
    conversations[reason] = (conversations[reason] ?? 0) + 1
    if (examples.length < MAX_EXAMPLES) examples.push({ id, reason })
  }

  skipMessages(skipped: ExtractedConversation['skipped']): void {
    addCounts(this.state.skipped.messages, skipped)
  }

  get foundConversation(): boolean {
    const { no_messages = 0, already_imported = 0 } = this.state.skipped.conversations
    return this.state.indexed + no_messages + already_imported > 0
  }

  /** What to save at a checkpoint. */
  checkpoint(): { indexedConversations: number; skipped: ImportSkipped } {
    return { indexedConversations: this.state.indexed, skipped: this.state.skipped }
  }

  /** What to save at the end of the file. */
  final(): { indexedConversations: number; skipped: ImportSkipped } {
    const { skipped } = this.state
    const conversations = { ...skipped.conversations }
    if (this.unreadable > 0) conversations.unreadable_json = this.unreadable
    return { indexedConversations: this.state.indexed, skipped: { ...skipped, conversations } }
  }
}

function addCounts(total: Record<string, number>, more: Record<string, number>): void {
  for (const [reason, count] of Object.entries(more)) total[reason] = (total[reason] ?? 0) + count
}

/** One line for places that can only show text, or undefined when nothing was left out. */
export function describeSkipped({ conversations, messages }: ImportSkipped): string | undefined {
  const list = (counts: Record<string, number>) =>
    Object.entries(counts)
      .map(([reason, count]) => `${reason} ${count}`)
      .join(', ')
  const lines = [
    Object.keys(conversations).length > 0 && `Conversations left out: ${list(conversations)}.`,
    Object.keys(messages).length > 0 && `Message content left out: ${list(messages)}.`,
  ].filter(Boolean)
  return lines.length > 0 ? lines.join(' ') : undefined
}
