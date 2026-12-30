// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DexieNotesStore } from '@/local-store/dexie/dexie-notes-store'
import { DefaultNoteRepository } from '@/repository'
import { emptyNoteProperties, noteIdSchema, type NoteId } from '@/shared/contracts'
import { engines, identity, openLibrary } from './stage4-harness'

describe.each(engines)('%s list changes', engine => {
  let db: Awaited<ReturnType<typeof openLibrary>>
  let repo: DefaultNoteRepository
  let now: string
  let a: NoteId
  let b: NoteId
  beforeEach(async () => {
    db = await openLibrary(engine)
    now = '2026-01-01T10:00:00.000Z'
    repo = new DefaultNoteRepository({ ...identity, localStore: db.store, clock: () => now })
    a = await repo.createNote({ title: 'A' })
    now = '2026-01-01T11:00:00.000Z'
    b = await repo.createNote({ title: 'B' })
    return () => db.close()
  })

  async function listen() {
    const query = repo.liveNoteList()
    await vi.waitFor(() => expect(query.getSnapshot()).toHaveLength(2))
    return query
  }

  it('reads just the edited row, preserves sibling identity and sorts against the stored clock', async () => {
    const q = await listen()
    try {
      const previous = q.getSnapshot()
      const read = vi.spyOn(db.store, 'listNotes')
      now = '2026-01-01T12:00:00.000Z'
      await repo.updateNote(a, { title: 'New A' })
      expect(read.mock.calls).toEqual([[[a]]])
      expect(q.getSnapshot()[1]).toBe(previous[0])
      expect(previous[1].title).toBe('A')
      expect(q.getSnapshot().map(n => n.title)).toEqual(['New A', 'B'])
      now = '2025-01-01T10:00:00.000Z'
      await repo.updateNote(b, { title: 'Back' })
      expect(read.mock.calls.at(-1)).toEqual([[b]])
      const after = q.getSnapshot()
      expect(after.map(n => n.title)).toEqual(['New A', 'Back'])
      await q.refresh()
      expect(q.getSnapshot()).toBe(after)
    } finally { q.dispose() }
  })

  it('falls back to the storage order on equal timestamps and rechecks filtered membership', async () => {
    const q = await listen()
    const folderId = await repo.createFolder({ name: 'Test' })
    const filtered = repo.liveNoteList({ folderId, search: 'match' })
    const other = repo.liveNoteList({ folderId })
    try {
      now = '2026-01-01T11:00:00.000Z'
      await repo.updateNote(a, { title: 'match', parentFolderId: folderId })
      expect(q.getSnapshot()).toEqual(await db.store.listNotes())
      expect(filtered.getSnapshot().map(n => n.id)).toEqual([a])
      expect(other.getSnapshot().map(n => n.id)).toEqual([a])
      await repo.updateNote(a, { title: 'different', parentFolderId: null })
      expect(filtered.getSnapshot()).toEqual([])
      expect(other.getSnapshot()).toEqual([])
      expect(q.getSnapshot()).toEqual(await db.store.listNotes())
    } finally { q.dispose(); filtered.dispose(); other.dispose() }
  })

  it('observes another writer and expires a previously unlocked row during an unrelated save', async () => {
    const q = await listen()
    const credentials = { masterPassword: 'local test phrase' }
    try {
      const peer = new DefaultNoteRepository({ ...identity, localStore: db.store })
      await peer.lockNote(a, credentials)
      await repo.updateNote(b, { title: 'B2' })
      expect(q.getSnapshot().find(n => n.id === a)).toMatchObject({ isLocked: true, preview: '', title: 'Locked note' })
      await repo.unlockNoteForSession(a, credentials)
      expect(q.getSnapshot().find(n => n.id === a)?.title).toBe('A')
      now = '2026-01-01T13:00:00.000Z'
      await repo.getNote(a)
      await repo.updateNote(b, { title: 'B3' })
      expect(q.getSnapshot()).toEqual(await db.store.listNotes())
    } finally { q.dispose() }
  })

  it('does not drop either edit when reads finish in reverse order', async () => {
    const q = await listen()
    const read = db.store.listNotes.bind(db.store)
    let resume!: () => void
    const pending = new Promise<void>(r => { resume = r })
    let firstReturned = false
    vi.spyOn(db.store, 'listNotes').mockImplementationOnce(async ids => {
      const stale = await read(ids)
      firstReturned = true
      await pending
      return stale
    })
    try {
      const first = repo.updateNote(a, { title: 'A2' })
      await vi.waitFor(() => expect(firstReturned).toBe(true))
      await repo.updateNote(b, { title: 'B2' })
      const latest = q.getSnapshot()
      resume()
      await first
      expect(q.getSnapshot()).toBe(latest)
      expect(latest).toEqual(await read())
    } finally { resume(); q.dispose() }
  })

  async function addNewerTrash(count: number) {
    const sample = (await db.store.getNote(b))!
    const notes = Array.from({ length: count }, (_, i) => {
      const updatedAt = new Date(Date.parse(now) + i + 1).toISOString()
      return { ...sample, id: noteIdSchema.parse('trash_' + i), updatedAt, deletedAt: updatedAt, lastOpId: null }
    })
    await db.store.insertBackupBatch({ notes, folders: [], cryptoProfile: null })
  }

  it('keeps an indexed startup hint after trashing the latest note, without opening documents', async () => {
    now = '2026-01-01T12:00:00.000Z'
    await repo.deleteNote(b)
    const read = vi.spyOn(db.store, 'getNote')
    const list = vi.spyOn(db.store, 'listNotes')
    expect(await repo.firstVisibleNoteHint()).toEqual({ id: a, preloadEditor: true })
    expect(await repo.firstVisibleNoteId()).toBe(a)
    expect(read).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    await repo.deleteNote(a)
    expect(await repo.firstVisibleNoteHint()).toBeNull()
  })

  it('skips a short run of newer trash, but still rejects tied live candidates behind it', async () => {
    now = '2026-01-01T12:00:00.000Z'
    const chat = await repo.createNote({ properties: { ...emptyNoteProperties, kind: 'chat' } })
    await addNewerTrash(3)
    expect(await repo.firstVisibleNoteHint()).toEqual({ id: chat, preloadEditor: false })
    await repo.createNote({ title: 'tied' })
    expect(await repo.firstVisibleNoteHint()).toBeNull()
  })

  it('does not guess when a live tie straddles the Dexie probe limit', async () => {
    await repo.createNote({ title: 'tied' })
    await addNewerTrash(7)
    expect(await repo.firstVisibleNoteHint()).toBeNull()
  })

  it('bounds the Dexie startup probe when a long run of trash hides the first live row', async () => {
    await addNewerTrash(32)
    const list = vi.spyOn(db.store, 'listNotes')
    if (engine === 'Dexie') {
      const { notes, noteList } = (db.store as DexieNotesStore).db
      let reads = 0
      notes.hook('reading', () => { throw new Error('Unexpected note body read') })
      noteList.hook('reading', row => {
        reads++
        return row
      })
      expect(await repo.firstVisibleNoteHint()).toBeNull()
      expect(reads).toBeGreaterThan(0)
      expect(reads).toBeLessThanOrEqual(8)
    } else {
      expect(await repo.firstVisibleNoteHint()).toEqual({ id: b, preloadEditor: true })
    }
    expect(list).not.toHaveBeenCalled()
  })

  it('only hints editor code for an unambiguous ordinary note, without opening bodies', async () => {
    const get = vi.spyOn(db.store, 'getNote')
    expect(await repo.firstVisibleNoteHint()).toEqual({ id: b, preloadEditor: true })
    expect(get).not.toHaveBeenCalled()
    now = '2026-01-01T12:00:00.000Z'
    const chat = await repo.createNote({ properties: { ...emptyNoteProperties, kind: 'chat' } })
    expect(await repo.firstVisibleNoteHint()).toEqual({ id: chat, preloadEditor: false })
    await repo.createNote({ title: 'tied' })
    expect(await repo.firstVisibleNoteHint()).toBeNull()
    now = '2026-01-01T13:00:00.000Z'
    await repo.lockNote(b, { masterPassword: 'synthetic key' })
    expect(await repo.firstVisibleNoteHint()).toEqual({ id: b, preloadEditor: false })
  })
})
