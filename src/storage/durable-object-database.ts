/** The part of a Durable Object's `ctx.storage` that memgoose uses */
export interface DurableObjectStorage {
  sql: { exec(query: string, ...params: any[]): { toArray(): any[] } }
  transactionSync<T>(run: () => T): T
}

/**
 * Wraps the SQLite database of a Cloudflare Durable Object in the part of
 * better-sqlite3's API that SqliteStorageStrategy uses.
 *
 * Durable Objects don't allow custom SQL functions, so `function` does nothing.
 * Queries that need one ($regex, regex values and $all) fail with "no such function".
 *
 * @example
 * createDatabase({
 *   storage: 'sqlite',
 *   sqlite: { database: durableObjectDatabase(ctx.storage) }
 * })
 */
export function durableObjectDatabase(storage: DurableObjectStorage): any {
  const all = (query: string, params: any[]) => storage.sql.exec(query, ...params).toArray()

  return {
    exec: (query: string) => void all(query, []),
    prepare: (query: string) => ({
      all: (...params: any[]) => all(query, params),
      get: (...params: any[]) => all(query, params)[0],
      run: (...params: any[]) => {
        all(query, params)
        return { changes: all('SELECT changes() AS changes', [])[0].changes }
      }
    }),
    transaction:
      (run: (...args: any[]) => any) =>
      (...args: any[]) =>
        storage.transactionSync(() => run(...args)),
    function: () => {}
  }
}
