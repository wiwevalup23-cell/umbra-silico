// @vitest-environment node
/// <reference types="node" />
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SqlBindValue, SqlDatabase } from '@/local-store/sqlite/sqlite-driver'
import {
  createSqliteNotesStore,
  initializeSqliteNotesStore,
} from '@/local-store/sqlite/sqlite-notes-store'
import { DefaultNoteRepository } from '@/repository'
import { documentV1Contract } from '@/shared/contracts'

// Node 20 can still run the rest of the suite. Native SQLite needs Node 22.13+.
const sqlite = process.getBuiltinModule('node:sqlite')

function bindings(values: SqlBindValue[]) {
  return Object.fromEntries(values.map((value, index) => [`$${index + 1}`, value]))
}

/** Exercise the production SQL (including $1 parameters) without opening a Tauri profile. */
class TestDatabase implements SqlDatabase {
  readonly db: DatabaseSync = new sqlite.DatabaseSync(':memory:')

  async execute(query: string, values: SqlBindValue[] = []) {
    const result = this.db.prepare(query).run(bindings(values))
    return { rowsAffected: Number(result.changes) }
  }

  async select<T extends Record<string, unknown>>(query: string, values: SqlBindValue[] = []) {
    return this.db.prepare(query).all(bindings(values)) as T[]
  }
}

describe.skipIf(!sqlite)('native SQLite notes store', () => {
  let driver: TestDatabase

  beforeEach(async () => {
    driver = new TestDatabase()
    await initializeSqliteNotesStore(driver)
  })

  afterEach(() => driver.db.close())

  it('counts only pending rows without parsing payloads or limiting to one batch', async () => {
    const store = createSqliteNotesStore(driver)
    expect(await store.countPendingOps()).toBe(0)
    const insert = driver.db.prepare(`insert into note_ops
      (op_id, note_id, user_id, device_id, type, payload, created_at, status)
      values (?, 'note', 'user', 'device', 'note.update', 'invalid JSON', '2026-01-01', ?)`)
    insert.run('failed', 'failed')
    insert.run('synced', 'synced')
    insert.run('syncing', 'syncing')
    for (let i = 1; i <= 1001; i++) {
      insert.run('pending_' + i, 'pending')
      if (i === 51) expect(await store.countPendingOps()).toBe(51)
    }
    expect(await store.countPendingOps()).toBe(1001)
  })

  it('persists both edits and their revisions through overlapping repository calls', async () => {
    const store = createSqliteNotesStore(driver)
    let tick = 0
    const repository = new DefaultNoteRepository({
      localStore: store,
      userId: 'stage1_user',
      deviceId: 'stage1_device',
      clock: () => new Date(++tick * 1000).toISOString(),
    })
    const id = await repository.createNote({ title: 'Before' })
    const document = {
      ...documentV1Contract.createEmpty(),
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }],
      },
    }

    const revisions = await Promise.all([
      repository.updateNote(id, { title: 'Manual' }),
      repository.updateNote(id, { document }),
    ])
    expect(revisions).toEqual([2, 3])
    expect(await createSqliteNotesStore(driver).getNote(id)).toMatchObject({
      localRevision: 3, title: 'Manual', document,
    })
    expect((await repository.listNoteVersions(id)).map((item) => item.title))
      .toEqual(['Manual', 'Manual', 'Before'])
  })
})
