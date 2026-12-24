import { toAiModelError } from './ai-error'
import type { Env } from './types'

/** Changing either means a new Vectorize index and embedding everything again. */
const MODEL = '@cf/google/embeddinggemma-2'
const DIMENSIONS = 512

/** Cloudflare's model page states no maximum. 21 texts per call is known to work. */
const TEXTS_PER_CALL = 20
const PARALLEL_CALLS = 4

/** The task prefix the model expects on documents. */
export const documentInput = (title: string, text: string) => `title: ${title} | text: ${text}`

export async function embedDocuments(inputs: string[], env: Env): Promise<number[][]> {
  const calls: string[][] = []
  for (let i = 0; i < inputs.length; i += TEXTS_PER_CALL) calls.push(inputs.slice(i, i + TEXTS_PER_CALL))

  const vectors: number[][] = []
  for (let i = 0; i < calls.length; i += PARALLEL_CALLS) {
    const results = await Promise.all(calls.slice(i, i + PARALLEL_CALLS).map((input) => embed(input, env)))
    vectors.push(...results.flat())
  }
  return vectors
}

export async function embedQuery(query: string, env: Env): Promise<number[]> {
  const [vector] = await embed([`task: search result | query: ${query}`], env)
  return vector
}

/** Throws AiModelError, which is safe to report, when the model fails. */
async function embed(input: string[], env: Env): Promise<number[][]> {
  try {
    return await runModel(input, env)
  } catch (err) {
    throw toAiModelError(err, 'embedding', MODEL)
  }
}

async function runModel(input: string[], env: Env): Promise<number[][]> {
  const ai = env.AI as unknown as { run(model: string, input: unknown): Promise<unknown> }
  const reply = (await ai.run(MODEL, { input, dimensions: DIMENSIONS })) as {
    data?: Array<{ embedding?: number[] }>
  }
  const vectors = reply.data?.map(({ embedding }) => embedding ?? []) ?? []
  if (vectors.length !== input.length || vectors.some((v) => v.length !== DIMENSIONS)) {
    throw new Error(`${MODEL} returned ${vectors.length} vectors for ${input.length} texts, or a wrong size`)
  }
  return vectors
}
