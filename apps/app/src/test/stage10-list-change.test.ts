// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DefaultNoteRepository } from '@/repository'
import { emptyNoteProperties, type NoteId } from '@/shared/contracts'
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
