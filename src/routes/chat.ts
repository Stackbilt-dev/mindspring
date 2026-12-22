import { Hono } from 'hono'
import type { Env } from '../lib/types'
import { searchPassages, type SearchOutcome } from '../lib/conversation-search'
import { toResult } from '../lib/search-result'
import { aiFailure } from '../lib/ai-error'
import { generateChatResponse } from '../lib/generate'

const chat = new Hono<{ Bindings: Env }>()

const MAX_SOURCES = 8
const MIN_SCORE = 0.2

/**
 * POST /api/chat — RAG chat endpoint.
 *
 * Accepts a question and optional conversation history.
 * Retrieves relevant passages by meaning and by keyword,
 * then generates a synthesized response using Workers AI.
 *
 * Body:
 *   {
 *     "question": "What patterns exist in my coding questions?",
 *     "history": [
 *       { "role": "user", "content": "..." },
 *       { "role": "assistant", "content": "..." }
 *     ]
 *   }
 *
 * Response:
 *   {
 *     "answer": "...",
 *     "sources": [{ "id": "...", "title": "...", "score": 0.87, "position": 4, "url": "..." }],
 *     "incomplete": false
 *   }
 *
 * If the model fails: 502 with { error, code, sources, incomplete }, so the search
 * results are still usable.
 */
chat.post('/', async (c) => {
  const body = await c.req.json<{
    question: string
    history?: Array<{ role: 'user' | 'assistant'; content: string }>
  }>()

  const { question, history = [] } = body

  if (!question || question.trim().length === 0) {
    return c.json({ error: 'question is required' }, 400)
  }

  if (question.length > 2000) {
    return c.json({ error: 'question must be under 2000 characters' }, 400)
  }

  // 1. Retrieve relevant passages
  let found: SearchOutcome
  try {
    found = await searchPassages(question, MAX_SOURCES, MIN_SCORE, c.env)
  } catch (err) {
    const { code, message } = aiFailure(err)
    return c.json({ error: message, code, sources: [] }, 502)
  }
  const { results, incomplete } = found

  if (results.length === 0) {
    return c.json({
      answer:
        "I couldn't find any conversations relevant to your question. Try uploading more conversation exports, or rephrase your question.",
      sources: [],
      incomplete,
    })
  }

  const sources = results.map((hit) => {
    const { id, title, score, position, url } = toResult(hit, c.req.url)
    return { id, title, score, position, url }
  })

  // 2. Return the answer with source citations, or the reason there is none
  try {
    const answer = await generateChatResponse(question, results, history, c.env)
    return c.json({ answer, sources, incomplete })
  } catch (err) {
    const { code, message } = aiFailure(err)
    return c.json({ error: message, code, sources, incomplete }, 502)
  }
})

export { chat }
