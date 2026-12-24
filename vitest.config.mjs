// Some tests replay a whole import many times. On a busy computer they need more than the default 5 seconds.
export default { test: { testTimeout: 60_000 } }
