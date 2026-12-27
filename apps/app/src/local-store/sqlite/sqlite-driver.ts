export type SqlBindValue = string | number | null

export type SqlQueryResult = {
  rowsAffected: number
  lastInsertId?: number
}

export type SqlStatement = {
  query: string
  bindValues?: SqlBindValue[]
}

export interface SqlDatabase {
  execute(query: string, bindValues?: SqlBindValue[]): Promise<SqlQueryResult>
  executeTransaction?(statements: SqlStatement[]): Promise<void>
  select<TRow extends Record<string, unknown>>(
    query: string,
    bindValues?: SqlBindValue[],
  ): Promise<TRow[]>
}

export async function runSqlStatements(
  db: SqlDatabase,
  sql: string,
): Promise<void> {
  const statements = sql
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean)

  for (const statement of statements) {
    await db.execute(statement)
  }
}

// A single-connection driver cannot interleave an unrelated command between
// BEGIN and COMMIT. Keep the queue on the driver, including when two stores
// share one connection. SQLx already provides a native pooled transaction.
const connections = new WeakMap<SqlDatabase, Required<SqlDatabase>>()

export function withTransactions(db: SqlDatabase): Required<SqlDatabase> {
  if (db.executeTransaction) return db as Required<SqlDatabase>
  const existing = connections.get(db)
  if (existing) return existing
  let tail: Promise<unknown> = Promise.resolve()
  function schedule<T>(run: () => Promise<T>) {
    const work = tail.then(run, run)
    tail = work.then(() => undefined, () => undefined)
    return work
  }
  const connection: Required<SqlDatabase> = {
    execute: (sql, values) => schedule(() => db.execute(sql, values)),
    select: <T extends Record<string, unknown>>(sql: string, values?: SqlBindValue[]) =>
      schedule(() => db.select<T>(sql, values)),
    executeTransaction: (statements) => schedule(async () => {
      await db.execute('begin immediate')
      try {
        for (const statement of statements) {
          await db.execute(statement.query, statement.bindValues)
        }
        await db.execute('commit')
      } catch (error) {
        await db.execute('rollback')
        throw error
      }
    }),
  }
  connections.set(db, connection)
  return connection
}
