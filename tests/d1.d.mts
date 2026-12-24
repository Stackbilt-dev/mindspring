export declare function d1(): D1Database & {
  sqlite: { prepare(sql: string): { all(...params: unknown[]): any[]; get(...params: unknown[]): any } }
  calls: { queries: number; writes: number; failBatch: number; limit: number }
}
