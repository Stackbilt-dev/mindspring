import { expect, it } from 'vitest'
import { aiFailure } from '../ai-error'

it('does not turn an unexpected error into a user message', () => {
  const bug = new TypeError('internal detail')
  expect(() => aiFailure(bug)).toThrow(bug)
})
