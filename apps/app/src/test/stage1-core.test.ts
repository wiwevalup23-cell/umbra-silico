// @vitest-environment node
/// <reference types="node" />
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SqlBindValue, SqlDatabase } from '@/local-store/sqlite/sqlite-driver'
import {
  createSqliteNotesStore,
  initializeSqliteNotesStore,
} from '@/local-store/sqlite/sqlite-notes-store'
import { DefaultNoteRepository } from '@/repository'
import { documentV1Contract, noteIdSchema } from '@/shared/contracts'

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

  it('upgrades an existing outbox twice and serves both history reads in index order', async () => {
    // Start with populated tables from before the history index was introduced.
    driver.db.exec('drop index if exists note_ops_note_created_idx')
    const store = createSqliteNotesStore(driver)
    const id = noteIdSchema.parse('focus')
    const insert = driver.db.prepare(`insert into note_ops
      (op_id, note_id, user_id, device_id, type, payload, created_at)
      values (?, ?, 'user', 'device', 'note.update', '{}', ?)`)
    for (const i of [2, 1, 4, 3]) {
      const stamp = new Date(1700000000000 + i).toISOString()
      insert.run('op_' + i, id, stamp)
      insert.run('other_' + i, 'other', stamp)
    }

    const select = vi.spyOn(driver, 'select')
    async function history() {
      select.mockClear()
      const full = await store.listNoteOps(id)
      const summaries = await store.listNoteOpSummaries(id)
      expect(full.map((op) => op.opId)).toEqual(['op_4', 'op_3', 'op_2', 'op_1'])
      expect(summaries).toEqual(full.map(({ opId, createdAt }) => ({ opId, createdAt })))
      // Explain the actual adapter queries, including their original parameters.
      expect(select.mock.calls).toHaveLength(2)
      return select.mock.calls.map(([sql, values]) =>
        driver.db.prepare('explain query plan ' + sql).all(bindings(values ?? []))
          .map((item) => item.detail).join(' '),
      )
    }

    for (const plan of await history()) {
      expect(plan).not.toContain('note_ops_note_created_idx')
    }
    await initializeSqliteNotesStore(driver)
    await initializeSqliteNotesStore(driver)
    for (const plan of await history()) {
      expect(plan).toContain('SEARCH note_ops USING INDEX note_ops_note_created_idx')
      expect(plan).not.toContain('TEMP B-TREE')
    }
  })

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
