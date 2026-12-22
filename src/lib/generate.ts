import type { Env } from './types'
import { AiModelError, toAiModelError } from './ai-error'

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
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>
}

interface ConversationContext {
  id: string
  title: string
  text: string
  /** Null when only keywords matched. */
  score: number | null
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
    const relevance = ctx.score === null ? 'keyword match' : `relevance: ${Math.round(ctx.score * 100)}%`
    const entry = `\n---\n[${ctx.title}] (${relevance})\n${ctx.text}`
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

  return `You are MindSpring, an insight engine that analyzes a user's AI conversation history. You have access to relevant conversations retrieved by search.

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
 * Throws AiModelError when the call fails or the model returns no answer.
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
    throw toAiModelError(err, 'chat', model)
  }

  const answer = readReply(result)
  const cutOff = result?.choices?.[0]?.finish_reason === 'length'
  if (isEmptyAnswer(answer)) {
    console.error(`Chat model ${model} returned no answer`)
    throw new AiModelError(
      'empty_response',
      cutOff
        ? `The chat model ${model} reached its response limit before it answered. Ask something narrower.`
        : `The chat model ${model} returned no answer. Try again or rephrase the question.`
    )
  }
  return cutOff ? `${answer}\n\n(This answer reached the response limit and is cut off.)` : answer
}
