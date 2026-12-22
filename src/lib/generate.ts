import type { Env } from './types'

/**
 * Text generation via Cloudflare Workers AI.
 *
 * The model comes from the CHAT_MODEL variable, because Cloudflare retires
 * models. Truncates context to a fixed budget.
 */

/** Used when CHAT_MODEL is not set. Keep in step with wrangler.toml. */
export const DEFAULT_CHAT_MODEL = '@cf/google/gemma-4-26b-a4b-it'
const MAX_CONTEXT_CHARS = 16000 // ~4K tokens of context
const MAX_RESPONSE_TOKENS = 4096 // Includes reasoning tokens on reasoning models

interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** Workers AI models reply in one of two shapes. */
interface GenerateResult {
  response?: unknown
  choices?: Array<{ message?: { content?: unknown } }>
}

interface ConversationContext {
  id: string
  title: string
  text: string
  score: number
}

export type ChatFailureCode =
  | 'model_retired'
  | 'model_not_available'
  | 'ai_quota_exceeded'
  | 'ai_busy'
  | 'empty_response'
  | 'model_error'

/** A generation failure with a message that is safe to show to the user. */
export class ChatModelError extends Error {
  constructor(
    readonly code: ChatFailureCode,
    message: string
  ) {
    super(message)
    this.name = 'ChatModelError'
  }
}

/** https://developers.cloudflare.com/workers-ai/platform/errors/ */
const FAILURE_BY_WORKERS_AI_CODE: Record<string, Exclude<ChatFailureCode, 'empty_response'>> = {
  '5028': 'model_retired',
  '5007': 'model_retired',
  '3042': 'model_retired',
  '5016': 'model_not_available',
  '5018': 'model_not_available',
  '3041': 'model_not_available',
  '5035': 'model_not_available',
  '3036': 'ai_quota_exceeded',
  '3040': 'ai_busy',
  '3007': 'ai_busy',
  '3008': 'ai_busy',
}

function toChatModelError(err: unknown, model: string): ChatModelError {
  // Workers AI errors read "5028: <description>", sometimes after a class name.
  const workersAiCode = /(?:^|\s)(\d{4}):\s/.exec(String(err))?.[1] ?? ''
  const code = FAILURE_BY_WORKERS_AI_CODE[workersAiCode] ?? 'model_error'
  const messages: Record<Exclude<ChatFailureCode, 'empty_response'>, string> = {
    model_retired: `The chat model ${model} is no longer available on Workers AI. Set CHAT_MODEL to a current model.`,
    model_not_available: `This Cloudflare account cannot use the chat model ${model}. It may need the Workers Paid plan or a license agreement. Set CHAT_MODEL to another model.`,
    ai_quota_exceeded: "This Cloudflare account has used today's free Workers AI allowance.",
    ai_busy: 'Workers AI is busy or timed out. Try again shortly.',
    model_error: `The chat model ${model} failed. The Worker logs have the details.`,
  }
  return new ChatModelError(code, messages[code])
}

/** The error to report for a failed generation. Unexpected errors are rethrown. */
export function chatFailure(err: unknown): { code: ChatFailureCode; message: string } {
  if (!(err instanceof ChatModelError)) throw err
  return { code: err.code, message: err.message }
}

/** Shown in place of a generated answer: the reason, then the retrieved text. */
export function excerptsInstead(
  reason: string,
  contexts: ConversationContext[],
  count: number
): string {
  const excerpts = contexts
    .slice(0, count)
    .map((ctx, i) => `${i + 1}. ${ctx.title}: ${ctx.text.slice(0, 300).replace(/\s+/g, ' ')}`)
  return [reason, '', 'Excerpts from the sources:', '', ...excerpts].join('\n')
}

function readReply(result: GenerateResult | null | undefined): string {
  const text = result?.choices?.[0]?.message?.content ?? result?.response
  return typeof text === 'string' ? text : ''
}

/** True when nothing is left after removing reasoning, closed or cut off. */
function isEmptyAnswer(text: string): boolean {
  return text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim() === ''
}

/**
 * Build the system prompt for RAG chat.
 * Frames the model as an analyst of the user's conversation history.
 */
function buildSystemPrompt(contexts: ConversationContext[]): string {
  let contextBlock = ''
  let totalChars = 0

  for (const ctx of contexts) {
    const entry = `\n---\n[${ctx.title}] (relevance: ${Math.round(ctx.score * 100)}%)\n${ctx.text}`
    if (totalChars + entry.length > MAX_CONTEXT_CHARS) {
      // Truncate this entry to fit
      const remaining = MAX_CONTEXT_CHARS - totalChars
      if (remaining > 200) {
        contextBlock += entry.slice(0, remaining) + '...'
      }
      break
    }
    contextBlock += entry
    totalChars += entry.length
  }

  return `You are MindSpring, an insight engine that analyzes a user's AI conversation history. You have access to relevant conversations retrieved by semantic search.

Your role:
- Synthesize insights ACROSS multiple conversations, not just summarize one
- Identify patterns, recurring themes, contradictions, and evolution of thought
- When you reference specific conversations, mention their title
- Be direct and insightful — surface things the user might not have noticed
- If the retrieved context doesn't contain relevant information, say so honestly

Retrieved conversations:
${contextBlock}`
}

/**
 * Generate a RAG chat response.
 * 1. Takes retrieved conversation contexts from semantic search
 * 2. Builds a system prompt with the context
 * 3. Sends the user's question + optional chat history to the model
 *
 * Throws ChatModelError when the call fails or the model returns no answer.
 */
export async function generateChatResponse(
  question: string,
  contexts: ConversationContext[],
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  env: Env
): Promise<string> {
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(contexts) },
  ]

  // Include recent chat history (last 4 exchanges max to fit context)
  const recentHistory = history.slice(-8)
  for (const msg of recentHistory) {
    messages.push({ role: msg.role, content: msg.content })
  }

  // Add the current question
  messages.push({ role: 'user', content: question })

  const model = env.CHAT_MODEL || DEFAULT_CHAT_MODEL
  let result: GenerateResult
  try {
    result = (await env.AI.run(model as keyof AiModels, {
      messages,
      max_tokens: MAX_RESPONSE_TOKENS,
      temperature: 0.7,
    })) as GenerateResult
  } catch (err) {
    console.error(`Chat model ${model} failed:`, err)
    throw toChatModelError(err, model)
  }

  const answer = readReply(result)
  if (isEmptyAnswer(answer)) {
    console.error(`Chat model ${model} returned no answer`)
    throw new ChatModelError(
      'empty_response',
      `The chat model ${model} returned no answer. Try again or rephrase the question.`
    )
  }
  return answer
}
