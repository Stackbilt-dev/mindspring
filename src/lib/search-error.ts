/**
 * Search could not run. This is different from "nothing matched", and callers
 * must not turn it into an empty result. The app answers it with a 502.
 */
export class SearchFailedError extends Error {
  readonly code = 'search_failed'

  constructor(cause: unknown, message = 'Search failed. Try again. The Worker logs have the details.') {
    super(message, { cause })
    this.name = 'SearchFailedError'
  }
}
