/** Workers AI failures, translated into messages that are safe to show to the user. */

export type AiFailureCode =
  | 'model_retired'
  | 'model_not_available'
  | 'ai_quota_exceeded'
  | 'ai_busy'
  | 'empty_response'
  | 'model_error'

export class AiModelError extends Error {
  constructor(
    readonly code: AiFailureCode,
    message: string
  ) {
    super(message)
    this.name = 'AiModelError'
  }
}

/** https://developers.cloudflare.com/workers-ai/platform/errors/ */
const FAILURE_BY_WORKERS_AI_CODE: Record<string, Exclude<AiFailureCode, 'empty_response'>> = {
  '5028': 'model_retired',
  '5007': 'model_retired',
  '3042': 'model_retired',
  '5016': 'model_not_available',
  '5018': 'model_not_available',
  '3041': 'model_not_available',
  '5035': 'model_not_available',
  '3036': 'ai_quota_exceeded',
  // Not documented, but returned live: https://github.com/cloudflare/developer-platform/issues/220
  '4006': 'ai_quota_exceeded',
  '3040': 'ai_busy',
  '3007': 'ai_busy',
  '3008': 'ai_busy',
}

/** Logs the original error and returns the one to report. */
export function toAiModelError(
  err: unknown,
  kind: 'chat' | 'embedding',
  model: string
): AiModelError {
  const name = `${kind} model ${model}`
  console.error(`The ${name} failed:`, err)

  // Workers AI errors read "5028: <description>", sometimes after a class name.
  const workersAiCode = /(?:^|\s)(\d{4}):\s/.exec(String(err))?.[1] ?? ''
  const code = FAILURE_BY_WORKERS_AI_CODE[workersAiCode] ?? 'model_error'
  const advice = kind === 'chat' ? ' Set CHAT_MODEL to another model.' : ''
  const messages: Record<Exclude<AiFailureCode, 'empty_response'>, string> = {
    model_retired: `The ${name} does not exist on Workers AI, or is no longer available.${advice}`,
    model_not_available: `This Cloudflare account cannot use the ${name}. It may need the Workers Paid plan or a license agreement.${advice}`,
    ai_quota_exceeded: "This Cloudflare account has used today's free Workers AI allowance.",
    ai_busy: 'Workers AI is busy or timed out. Try again shortly.',
    model_error: `The ${name} failed. The Worker logs have the details.`,
  }
  return new AiModelError(code, messages[code])
}

/** The error to report for a failed AI call. Unexpected errors are rethrown. */
export function aiFailure(err: unknown): { code: AiFailureCode; message: string } {
  if (!(err instanceof AiModelError)) throw err
  return { code: err.code, message: err.message }
}
