/// <reference types="node" />
import 'fake-indexeddb/auto'
import { DatabaseSync } from 'node:sqlite'
import { userIdSchema, deviceIdSchema } from '@/shared/contracts'
import type { SqlBindValue, SqlDatabase } from '@/local-store/sqlite/sqlite-driver'
import { initializeSqliteNotesStore, SqliteNotesStore } from '@/local-store/sqlite/sqlite-notes-store'
import { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { DexieImagesStore } from '@/local-store/dexie/dexie-images-store'
import { SqliteImagesStore } from '@/local-store/sqlite/sqlite-images-store'
import type { LocalImagesStore, LocalNotesStore } from '@/local-store/contracts'

export const engines = ['SQLite', 'Dexie'] as const
export const identity = { userId: userIdSchema.parse('test'), deviceId: deviceIdSchema.parse('device') }

export async function openLibrary(engine: typeof engines[number]): Promise<{
  store: LocalNotesStore
  images: LocalImagesStore
  failInsertion(id: string): void
  close(): Promise<void>
}> {
  if (engine === 'Dexie') {
    const store = new DexieNotesStore({ databaseName: 'batch-' + crypto.randomUUID() })
    return {
      store,
      images: new DexieImagesStore({ database: store.db }),
      failInsertion(id) {
        store.db.notes.hook('creating', (_key, row) => {
          if (row.id === id) throw new Error('simulated failure')
        })
      },
      close: () => store.db.delete(),
    }
  }
  const db = new DatabaseSync(':memory:')
  function bind(values: SqlBindValue[]) {
    return Object.fromEntries(values.map((v, i) => ['$' + (i + 1), v]))
  }
  const driver: SqlDatabase = {
    async execute(query, values = []) {
      return { rowsAffected: Number(db.prepare(query).run(bind(values)).changes) }
    },
    async select<T extends Record<string, unknown>>(query: string, values: SqlBindValue[] = []) {
      return db.prepare(query).all(bind(values)) as T[]
    },
  }
  await initializeSqliteNotesStore(driver)
  const files = new Map<string, Uint8Array>()
  return {
    store: new SqliteNotesStore(driver),
    images: new SqliteImagesStore(driver, {
      async read(key) { return files.get(key) ?? null },
      async write(key, bytes) { files.set(key, bytes) },
      async remove(key) { files.delete(key) },
      async move(from, to) {
        const bytes = files.get(from)
        if (bytes) files.set(to, bytes)
        files.delete(from)
      },
    }),
    failInsertion(id) {
      if (!/^\w+$/.test(id)) throw new Error('invalid fixture')
      db.exec(`create trigger stop_insert before insert on notes when new.id = '${id}'
        begin select raise(abort, 'simulated failure'); end`)
    },
    async close() { db.close() },
  }
}
