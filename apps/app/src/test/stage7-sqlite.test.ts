// @vitest-environment node
/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, expect, it, vi } from 'vitest'
import { createChatDocumentFromMessages, parseChatMessages } from '@/chat'
import type { SqlBindValue, SqlDatabase } from '@/local-store/sqlite/sqlite-driver'
import { initializeSqliteNotesStore, SqliteNotesStore } from '@/local-store/sqlite/sqlite-notes-store'
import { DefaultNoteRepository } from '@/repository'

function chat(count: number) {
  return createChatDocumentFromMessages(Array.from({ length: count }, (_, index) => ({
    id: 'm' + index, createdAt: '2026-12-28T00:00:00.000Z',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Сообщение ' + index }] },
      { type: 'imageBlock', attrs: { imageId: 'attachment_' + index } },
    ],
  })))
}

let db: DatabaseSync
let driver: SqlDatabase
let repo: DefaultNoteRepository
let store: SqliteNotesStore

beforeEach(async () => {
  db = new DatabaseSync(':memory:')
  const bindings = (values: SqlBindValue[]) =>
    Object.fromEntries(values.map((v, i) => ['$' + (i + 1), v]))
  driver = {
    async execute(query, values = []) {
      return { rowsAffected: Number(db.prepare(query).run(bindings(values)).changes) }
    },
    async select<T extends Record<string, unknown>>(query: string, values: SqlBindValue[] = []) {
      return db.prepare(query).all(bindings(values)) as T[]
    },
  }
  await initializeSqliteNotesStore(driver)
  store = new SqliteNotesStore(driver)
  repo = new DefaultNoteRepository({ localStore: store, userId: 'u', deviceId: 'd' })
  return () => db.close()
})

function refs() {
  return db.prepare('select refs from chat_pages order by refs').all().map((row) => row.refs)
}

it('shares current and historical pages, releases each last owner and preserves pending operations', async () => {
  const id = await repo.createNote({ document: chat(101) })
  expect(refs()).toEqual([2, 2])
  const [old] = await store.listNoteOps(id)
  await repo.updateNote(id, { document: chat(102) })
  expect(refs()).toEqual([1, 2, 3])
  const [latest] = await store.listNoteOps(id)
  expect(await store.listPendingOps(2)).toEqual([old, latest])
  expect(JSON.stringify(db.prepare('select payload from note_ops').all())).not.toContain('attachment_88')
  expect(await store.readChatPage(id, 1)).toEqual(chat(102).content.content![1])
  expect(await store.readChatPage(id, 2)).toBeNull()
  await store.deleteOps([old.opId])
  expect(refs()).toEqual([2, 2])
  await store.hardDeleteNote(id)
  expect(refs()).toEqual([1, 1])
  expect(await store.listPendingOps(2)).toEqual([latest])
  await store.deleteOps([latest.opId])
  expect(refs()).toEqual([])
})

it('migrates snapshots in both directions, rolls back on a late fault and erases pages on lock', async () => {
  const id = await repo.createNote({ document: chat(101) })
  await repo.updateNote(id, { document: chat(102) })
  const history = await store.listNoteOps(id)
  const before = await repo.readBackupData()
  await store.migrateChatStorage(id, 'inline')
  expect(refs()).toEqual([])
  expect(await store.readChatPage(id, 1)).toEqual(chat(102).content.content![1])
  expect(await store.listNoteOps(id)).toEqual(history)
  db.exec(`create trigger fail_migration before update of payload on note_ops
    begin select raise(abort, 'migration interrupted'); end`)
  await expect(store.migrateChatStorage(id, 'paged')).rejects.toThrow('migration interrupted')
  expect(refs()).toEqual([])
  expect(await repo.readBackupData()).toEqual(before)
  expect(await store.listNoteOps(id)).toEqual(history)
  db.exec('drop trigger fail_migration')
  await store.migrateChatStorage(id, 'paged')
  await store.migrateChatStorage(id, 'paged')
  await initializeSqliteNotesStore(driver)
  expect(refs()).toEqual([1, 2, 3])
  expect(await new SqliteNotesStore(driver).listNoteOps(id)).toEqual(history)
  expect(await repo.readBackupData()).toEqual(before)
  await repo.restoreNoteVersion(id, history[1].opId)
  expect((await store.getNote(id))?.document).toEqual(chat(101))
  await repo.lockNote(id, { masterPassword: 'synthetic test password' })
  expect(refs()).toEqual([])
  expect(await store.readChatPage(id, 0)).toBeNull()
  expect(await store.searchNoteIds('СООБЩЕНИЕ')).toEqual([])
  expect((await store.listNotes([id]))[0]?.isLocked).toBe(true)
  expect(JSON.stringify(await repo.readBackupData())).not.toContain('attachment_88')
  expect(JSON.stringify(await store.listVersions(id))).not.toContain('Сообщение')
})

it('reads an intact page independently while rejecting incomplete full documents', async () => {
  const id = await repo.createNote({ document: chat(101) })
  db.exec(`delete from chat_pages where instr(data, '"attachment_100"') > 0`)
  expect(await store.readChatPage(id, 0)).toEqual(chat(101).content.content![0])
  await expect(store.readChatPage(id, 1)).rejects.toThrow(/chat page/i)
  await expect(store.getNote(id)).rejects.toThrow(/chat page/i)
  await expect(store.listPendingOps(1)).rejects.toThrow(/chat page/i)
  await expect(store.migrateChatStorage(id, 'inline')).rejects.toThrow(/chat page/i)
})

it('loads only requested tail pages for the workspace while ordinary reads stay complete', async () => {
  const document = chat(300)
  const id = await repo.createNote({
    document,
    properties: { kind: 'chat', status: 'none', markers: [], tags: [] },
  })
  const read = vi.spyOn(driver, 'select')
  const tail = await store.getWorkspaceNote(id, 100)
  expect(tail?.total).toBe(300)
  expect(parseChatMessages(tail!.note.document!)).toEqual(parseChatMessages(document).slice(-100))
  const pageCalls = read.mock.calls.filter(([query]) => query.includes('from chat_pages'))
  expect(pageCalls).toHaveLength(1)
  expect(JSON.parse(String(pageCalls[0][1]![0]))).toHaveLength(1)
  expect((await store.getNote(id))?.document).toEqual(document)
  expect(await store.getWorkspaceNote(id, 300)).toEqual({
    note: await store.getNote(id), total: 0, otherParticipant: null,
  })
  await store.migrateChatStorage(id, 'inline')
  expect((await store.getWorkspaceNote(id, 100))?.note.document).toEqual(document)
  await store.hardDeleteNote(id)
  expect(await store.getWorkspaceNote(id, 100)).toBeNull()
})
