import type { ExtractedConversation } from './extract'
import type { ConversationSkipReason, ImportSkipped } from './types'

const MAX_EXAMPLES = 50

/** The file will never import, so trying again is pointless. The message is shown to the user. */
export class UnusableFileError extends Error {}

/** Counts what an import indexed and what it left out, and why. */
export class ImportReport {
  readonly counts: { indexed: number; skipped: ImportSkipped }

  /** Pass the counts of the run that this one continues. */
  constructor(earlier?: { indexed: number; skipped: ImportSkipped }) {
    this.counts = earlier
      ? structuredClone({ indexed: earlier.indexed, skipped: earlier.skipped })
      : { indexed: 0, skipped: { conversations: {}, messages: {}, examples: [] } }
  }

  indexed(): void {
    this.counts.indexed++
  }

  skipConversation(id: string | null, reason: ConversationSkipReason): void {
    const { conversations, examples } = this.counts.skipped
    conversations[reason] = (conversations[reason] ?? 0) + 1
    if (examples.length < MAX_EXAMPLES) examples.push({ id, reason })
  }

  skipMessages(skipped: ExtractedConversation['skipped']): void {
    addCounts(this.counts.skipped.messages, skipped)
  }

  get foundConversation(): boolean {
    const { unrecognized_format, unreadable_json, ...conversations } = this.counts.skipped.conversations
    return this.counts.indexed > 0 || Object.keys(conversations).length > 0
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
